import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { FAMILY_LABEL, type Family } from "../../shared/model";
import { isOtherIdentity } from "../routing/account-identity";
import type { Identity, LoginHandle } from "./adapter";

const CANCELED = "Sign-in was canceled.";

function wrongAccountMessage(family: Family, email: string | null): string {
  if (email) {
    return `You signed in as ${email}, which is a different ${FAMILY_LABEL[family]} account. Sign in using the original account, or use Add account for the other one.`;
  }
  if (family === "codex") {
    return "Couldn't tell which workspace member signed in, because Codex didn't return an email. Sign in again with the original account.";
  }
  return `Couldn't verify that this sign-in belongs to the original ${FAMILY_LABEL[family]} account. Sign in using the original account, or use Add account for a different login.`;
}

/**
 * Runs a re-login in a private temporary directory inside `home` and commits credentials into `home`
 * only after confirming the signed-in identity matches `expectedIdentity`.
 */
export async function runStagedLogin(options: {
  family: Family;
  home: string;
  expectedIdentity: string;
  prepare?: (staged: string) => Promise<void>;
  start: (staged: string) => Promise<LoginHandle>;
  readIdentity: (staged: string) => Promise<Identity>;
  commit: (staged: string, isCanceled: () => boolean) => Promise<void>;
  cleanup?: (staged: string) => Promise<void>;
}): Promise<LoginHandle> {
  const { family, home, expectedIdentity, prepare, start, readIdentity, commit, cleanup } = options;
  await mkdir(home, { recursive: true, mode: 0o700 });
  const staged = await mkdtemp(join(home, ".renew-"));
  const finishCleanup = (): Promise<void> =>
    Promise.resolve()
      .then(() => cleanup?.(staged))
      .catch(() => undefined)
      .then(() => rm(staged, { recursive: true, force: true }))
      .catch(() => undefined);
  try {
    await prepare?.(staged);
    const login = await start(staged);
    let canceled = false;
    return {
      get progress() {
        return login.progress;
      },
      onProgress: (listener) => login.onProgress(listener),
      submitCode: (code) => login.submitCode(code),
      cancel: () => {
        canceled = true;
        login.cancel();
      },
      finished: login.finished
        .then(async (result) => {
          if (!result.ok) return result;
          if (canceled) return { ok: false, message: CANCELED };
          const identity = await readIdentity(staged);
          if (
            !identity.signedIn ||
            !identity.identity ||
            isOtherIdentity(family, { identity: expectedIdentity, email: null }, identity)
          ) {
            return { ok: false, message: wrongAccountMessage(family, identity.email) };
          }
          if (canceled) return { ok: false, message: CANCELED };
          await commit(staged, () => canceled);
          if (canceled) return { ok: false, message: CANCELED };
          return result;
        })
        .finally(finishCleanup),
    };
  } catch (error) {
    await finishCleanup();
    throw error;
  }
}
