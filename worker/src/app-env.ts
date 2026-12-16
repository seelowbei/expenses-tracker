import type { Db } from "./db/client";
import type { User } from "./db/schema";
import type { Bindings } from "./env";

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface AppDeps {
  fetch: Fetcher;
}

export interface AppEnv {
  Bindings: Bindings;
  Variables: {
    db: Db;
    deps: AppDeps;
    user: User;
  };
}
