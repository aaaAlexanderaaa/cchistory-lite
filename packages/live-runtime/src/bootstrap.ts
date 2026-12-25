import { installRuntimeWarningFilter } from "@cchistory/canonical";
export { runWithAdaptiveHeap } from "./launcher-memory.js";

// Install before any importer dynamically loads `node:sqlite` through adapters.
installRuntimeWarningFilter();

export function isBrokenPipeError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error as NodeJS.ErrnoException).code === "EPIPE",
  );
}

export function installBrokenPipeHandler(): void {
  const onPipeError = (error: NodeJS.ErrnoException): void => {
    if (error?.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  };
  process.stdout.on("error", onPipeError);
  process.stderr.on("error", onPipeError);
}

export function settleLauncherExit(result: Promise<number>): void {
  result.then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      if (isBrokenPipeError(error)) {
        process.exitCode = 0;
        return;
      }
      writeLauncherError(error);
      process.exitCode = 1;
    },
  );
}

function writeLauncherError(error: unknown): void {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // stderr already closed (broken pipe).
  }
}
