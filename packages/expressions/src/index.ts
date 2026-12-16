export { ExpressionError, type ExpressionErrorCode } from "./errors.js";
export {
	parseExpression,
	parsePath,
	formatPath,
	MAX_EXPRESSION_LENGTH,
	MAX_PATH_DEPTH,
	MAX_NESTING_DEPTH,
	type Expression,
	type PathExpression,
	type PathRoot,
	type PathSegment,
	type BinaryOperator,
	type ComparisonOperator,
} from "./parser.js";
export { evaluate, getPath, CredentialReference, isCredentialReference, type ExpressionScope, type PathLookup } from "./evaluator.js";
export {
	parseTemplate,
	renderTemplate,
	renderSecretTemplate,
	evaluateValue,
	resolveDeep,
	collectReferences,
	credentialNames,
	hasExpressions,
	isSingleExpression,
	MAX_RESOLVE_DEPTH,
	type Template,
	type TemplatePart,
	type PathReference,
} from "./template.js";
export { hasOwn } from "./util.js";
