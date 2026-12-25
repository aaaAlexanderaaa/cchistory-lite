#!/usr/bin/env node

import { installBrokenPipeHandler, runWithAdaptiveHeap, settleLauncherExit } from "@cchistory/live-runtime/bootstrap";

installBrokenPipeHandler();

settleLauncherExit(runWithAdaptiveHeap(async () => {
  const { runLiteCli } = await import("./index.js");
  return runLiteCli(process.argv.slice(2));
}));
