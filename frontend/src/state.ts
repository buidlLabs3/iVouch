import type { ApiClient, AppConfig, User } from "./api.js";

export interface Session {
  api: ApiClient;
  user: User;
  config: AppConfig;
}

let current: Session | null = null;

export const setSession = (session: Session): void => {
  current = session;
};

export const session = (): Session => {
  if (!current) throw new Error("Session is not ready yet.");
  return current;
};

export const refreshUser = async (): Promise<User> => {
  const active = session();
  const user = await active.api.me();
  current = { ...active, user };
  return user;
};

export const isArbiter = (): boolean => session().user.isArbiter === true;
