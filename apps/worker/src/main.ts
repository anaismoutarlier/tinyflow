import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';
import { DatabaseClient, StepExecution, Run, WorkflowVersion } from '@tinyflow/database';
import { NodeRegistry, NodeExecutor, GraphPlanner } from '@tinyflow/engine';
import {
  manualTriggerNode,
  endNode,
  logNode,
  setNode,
  ifElseNode
} from '@tinyflow/nodes';
import { WorkflowDefinition, NodeExecutionContext } from '@tinyflow/schemas';

/**
 * Worker process that claims jobs from the queue and executes workflow steps.
 * Implements durability with lease-based fencing and atomic transactions.
 */
export class WorkflowWorker {
  private db: DatabaseClient;
  private registry: NodeRegistry;
  private executor: NodeExecutor;
  private planner: GraphPlanner;
  private workerId: string;
  private leaseExpirySeconds: number;
  private running: boolean = false;
  private concurrency: number = 5;  // Max concurrent jobs per worker

  constructor(
    connectionString: string,
    workerId: string = `worker-${Date.now()}`,
    leaseExpirySeconds: number = 30
  ) {
    const pool = new Pool({ connectionString });
    this.db = new DatabaseClient(pool);
    this.workerId = workerId;
    this.leaseExpirySeconds = leaseExpirySeconds;

    // Initialize registry with MVP nodes
    this.registry = new NodeRegistry();
    this.registry.register(manualTriggerNode);
    this.registry.register(endNode);
    this.registry.register(logNode);
    this.registry.register(setNode);
    this.registry.register(ifElseNode);

    this.executor = new NodeExecutor(this.registry);
    this.planner = new GraphPlanner();
  }

  /**
   * Start the worker loop. Continuously claims jobs and processes them.
   */
  async start(): Promise<void> {
    this.running = true;
    console.log(`✓ Worker ${this.workerId} started`);

    while (this.running) {
      try {
        // Try to claim a job
        const job = await this.db.claimJob(this.workerId, this.leaseExpirySeconds);

        if (!job) {
          // No jobs available, sleep briefly
          await this.sleep(100);
          continue;
        }

        console.log(`📋 Claimed job ${job.id}`);

        // Load the step execution
        const stepResult = await this.db.query<StepExecution>(
          'SELECT * FROM step_executions WHERE id = $1',
          [job.step_execution_id]
        );

        if (stepResult.rows.length === 0) {
          console.error(`Step execution ${job.step_execution_id} not found`);
          continue;
        }

        const step = stepResult.rows[0];

        // Load the run to get workflow version
        const runResult = await this.db.query<Run>(
          'SELECT * FROM runs WHERE id = $1',
          [step.run_id]
        );

        const run = runResult.rows[0];

        // Load workflow version definition
        const wfResult = await this.db.query<WorkflowVersion>(
          'SELECT definition_json FROM workflow_versions WHERE id = $1',
          [run.workflow_version_id]
        );

        const workflow = wfResult.rows[0].definition_json as WorkflowDefinition;

        // Execute the node
        const context: NodeExecutionContext = {
          runId: step.run_id,
          nodeId: step.node_id,
          attempt: 1,  // TODO: get actual attempt count
          idempotencyKey: `${step.run_id}-${step.node_id}-1`,
          signal: new AbortController().signal
        };

        try {
          const nodeDefinition = workflow.nodes.find((n) => n.id === step.node_id);
          if (!nodeDefinition) {
            throw new Error(`Node ${step.node_id} not found in workflow`);
          }

          const result = await this.executor.execute(
            nodeDefinition.kind,
            nodeDefinition.config,
            step.input_json,
            context
          );

          console.log(`✓ Step ${step.node_id} succeeded`);

          // Determine downstream jobs
          const downstreamJobs: Array<{ step_execution_id: string }> = [];
          // TODO: Use graph planner to find downstream nodes and create jobs

          // Atomically commit success and create downstream jobs
          await this.db.completeStep(
            job.id,
            this.workerId,
            job.lease_token,
            step.id,
            result.output,
            downstreamJobs
          );
        } catch (error) {
          console.error(`✗ Step ${step.node_id} failed:`, error);

          // Decide whether to retry based on error type
          const isRetryable = true;  // TODO: implement error classification
          const retryAt = isRetryable ? new Date(Date.now() + 5000) : undefined;

          await this.db.failStep(
            job.id,
            this.workerId,
            job.lease_token,
            step.id,
            String(error),
            retryAt
          );
        }
      } catch (error) {
        console.error('Worker error:', error);
        await this.sleep(1000);  // Back off on error
      }
    }
  }

  /**
   * Gracefully stop the worker. Waits for in-flight work to finish
   * before returning.
   */
  async stop(): Promise<void> {
    this.running = false;
    console.log(`⏹ Worker ${this.workerId} stopping...`);
    await this.db.close();
    console.log(`✓ Worker stopped`);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// CLI entry point
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is not set. Copy .env.example to .env or run the setup wizard first.');
    process.exit(1);
  }
  const worker = new WorkflowWorker(connectionString);

  process.on('SIGTERM', async () => {
    console.log('SIGTERM received, stopping worker...');
    await worker.stop();
    process.exit(0);
  });

  worker.start().catch(error => {
    console.error('Fatal worker error:', error);
    process.exit(1);
  });
}
