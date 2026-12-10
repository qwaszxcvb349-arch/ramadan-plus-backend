import type { Env } from "./env";
import type { AuthContext } from "./lib/auth";

export type App = { Bindings: Env; Variables: { auth: AuthContext } };
