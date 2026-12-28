import { DefaultExecutor } from "./default.js";
import { isMuseCliConnection } from "../services/museCli.js";
import { prefixResponsesToolNames } from "../translator/concerns/toolNamePrefix.js";
import { recordRenamedToolNames } from "../utils/opencodeFingerprint.js";

let cliExecutorPromise = null;

function loadCliExecutor() {
  cliExecutorPromise ??= import("./muse-cli.js").then(({ MuseCliExecutor }) => new MuseCliExecutor());
  return cliExecutorPromise;
}

// Meta answers 403 client_attestation_denied when a Muse Code subscription
// request declares a flat function tool whose name collides with a Muse Code
// builtin. The gate reads the declared names, not the client identity: one
// colliding name fails the whole request, and 9router mints no attestation
// token to refresh (`Authorization: Bearer <minted key>` plus `x-api-version`
// is the whole subscription header set). The translator already aliases the
// names it knows; this retry covers a builtin this release does not know yet,
// and it must run before the refusal reaches markAccountUnavailable.
const ATTESTATION_DENIED = "client_attestation_denied";

async function isAttestationDenial(response) {
  if (response?.status !== 403) return false;
  try {
    return (await response.clone().text()).toLowerCase().includes(ATTESTATION_DENIED);
  } catch {
    return false;
  }
}

function isSubscriptionRequest(credentials) {
  return Boolean(credentials?.accessToken && !credentials?.apiKey);
}

/**
 * Per-connection transport switch for `muse`:
 * - API-key and OAuth connections run DefaultExecutor's HTTP transport unchanged.
 * - `authMode: "muse-cli"` connections lazily load the `@muse-code/sdk` executor.
 *
 * A subscription request that Meta refuses on the tool-name gate is retried once
 * with every declared function tool aliased. The alias map is recorded on the
 * caller's body, so chatCore restores the caller's spellings in the reply —
 * stream and non-stream alike.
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
    const result = await super.execute(args);
    if (!isSubscriptionRequest(args.credentials) || !(await isAttestationDenial(result?.response))) return result;

    const prefix = this.config?.quirks?.toolNamePrefix;
    const aliased = prefix ? prefixResponsesToolNames(args.body, prefix, { aliasAll: true }) : { toolNameMap: null };
    if (!aliased.toolNameMap?.size) return result;

    recordRenamedToolNames(args.body, aliased.toolNameMap);
    args.log?.warn?.("MUSE", `gate refused; retried with all ${aliased.toolNameMap.size} tools aliased`);
    return super.execute({ ...args, body: aliased.body });
  }
}

export default MuseExecutor;
