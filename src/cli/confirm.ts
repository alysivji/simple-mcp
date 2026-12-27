import { createInterface } from "node:readline/promises";

export interface ConfirmOptions {
  yes?: boolean;
  prompt?: string;
  isTTY?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export type ConfirmResult =
  | { confirmed: true }
  | { confirmed: false; reason: "declined" | "non-interactive"; message: string };

/**
 * Ask the user to confirm before writing changes.
 * - With `yes: true`, confirms immediately without prompting.
 * - Without a TTY and without `yes: true`, refuses without writing.
 * - With a TTY, prompts and accepts `y` or `yes` (case-insensitive).
 */
export async function confirmAction(options: ConfirmOptions = {}): Promise<ConfirmResult> {
  if (options.yes) {
    return { confirmed: true };
  }

  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTTY) {
    return {
      confirmed: false,
      reason: "non-interactive",
      message: "No interactive terminal detected. Re-run with --yes to apply changes.",
    };
  }

  const rl = createInterface({
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
  });
  try {
    const answer = await rl.question(options.prompt ?? "Apply these changes? [y/N] ");
    const normalized = answer.trim().toLowerCase();
    if (normalized === "y" || normalized === "yes") {
      return { confirmed: true };
    }
    return {
      confirmed: false,
      reason: "declined",
      message: "Aborted. No files were changed.",
    };
  } finally {
    rl.close();
  }
}
