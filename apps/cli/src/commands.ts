/**
 * What `main.ts` can be asked to do. Without a command it is the setup
 * wizard, as it always was; the two others are for credentials (decisions F9,
 * F26).
 */
export const COMMANDS = ['credentials-keygen', 'credentials-reseal'] as const;

export type Command = 'setup' | (typeof COMMANDS)[number];

/**
 * The command the arguments name: the first argument when it is not an
 * option. Null for a word that is no command: the wizard is not run in place
 * of something that was misspelled.
 */
export function commandOf(args: string[]): Command | null {
  const first = args[0];
  if (first === undefined || first.startsWith('-')) return 'setup';
  return (COMMANDS as readonly string[]).includes(first) ? (first as Command) : null;
}
