import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { isSignedOut, sessionNotice } from "./session-notice";

/** Why the session ended. Under "me", so it survives the removal of account data below and in App. */
export const NOTICE_KEY = ["me", "notice"];

/** Drops all account data. `error` is the 401 that ended the session, if one did: its reason is kept to show. */
export function clearSession(client: QueryClient, error?: unknown) {
  const notice = sessionNotice(error);
  // Only ever set: the first 401 carries the reason, and later ones are plain because the session is gone.
  if (notice) client.setQueryData(NOTICE_KEY, notice);
  void client.cancelQueries({ queryKey: ["me"], exact: true });
  // Keep the observed profile query alive so mounted subscribers see sign-out.
  client.setQueryData(["me"], null);
  client.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
}

/** After this tab deleted the account: results of earlier actions hold its data too. */
export function clearDeletedAccount(client: QueryClient) {
  clearSession(client);
  client.setQueryData(NOTICE_KEY, "");
  client.getMutationCache().clear();
}

export function createAppQueryClient() {
  const onError = (error: unknown) => {
    if (isSignedOut(error)) clearSession(client, error);
  };
  const client = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } },
  });
  return client;
}
