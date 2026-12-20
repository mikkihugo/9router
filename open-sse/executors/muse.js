import { DefaultExecutor } from "./default.js";
import { isMuseCliConnection } from "../services/museCli.js";

let cliExecutorPromise = null;

function loadCliExecutor() {
  cliExecutorPromise ??= import("./muse-cli.js").then(({ MuseCliExecutor }) => new MuseCliExecutor());
  return cliExecutorPromise;
}

/**
 * Per-connection transport switch for `muse`:
 * - API-key and OAuth connections run DefaultExecutor's HTTP transport unchanged.
 * - `authMode: "muse-cli"` connections lazily load the `@muse-code/sdk` executor.
 */
export class MuseExecutor extends DefaultExecutor {
  constructor() {
    super("muse");
  }

  async execute(args) {
    if (isMuseCliConnection(args.credentials)) {
      const cliExecutor = await loadCliExecutor();
      return cliExecutor.execute(args);
    }
    return super.execute(args);
  }
}

export default MuseExecutor;
