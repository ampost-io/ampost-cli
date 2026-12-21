import type { Command } from "../cli.js";
import { accountsDisconnect, accountsGet, accountsList, platformSetsList } from "./accounts.js";
import { analyticsFollowers, analyticsOverview, analyticsPosts } from "./analytics.js";
import { authLogin, authLogout, authStatus, login, logout, status } from "./auth.js";
import { importCsv } from "./import-csv.js";
import { post, postsDiscard, postsEditPublished, postsGet, postsList, postsPublish, postsRetry, postsUnpublish } from "./posts.js";
import {
  webhooksCreate,
  webhooksDeliveries,
  webhooksDelete,
  webhooksGet,
  webhooksList,
  webhooksTest,
  webhooksUpdate,
} from "./webhooks.js";

/** In the order `ampost --help` lists them. */
export const COMMANDS: Command[] = [
  authLogin,
  authStatus,
  authLogout,
  login,
  logout,
  status,
  accountsList,
  accountsGet,
  accountsDisconnect,
  platformSetsList,
  post,
  postsList,
  postsGet,
  postsPublish,
  postsRetry,
  postsDiscard,
  postsUnpublish,
  postsEditPublished,
  importCsv,
  analyticsOverview,
  analyticsPosts,
  analyticsFollowers,
  webhooksList,
  webhooksGet,
  webhooksCreate,
  webhooksUpdate,
  webhooksDelete,
  webhooksTest,
  webhooksDeliveries,
];

/** Command groups: `ampost <group>` alone prints the group's help. */
export const GROUPS: Record<string, string> = {
  auth: "sign in through the browser, check the key in use, sign out",
  accounts: "connected social accounts",
  "platform-sets": "platform sets (one account per platform each)",
  posts: "list, read, publish, retry, discard, unpublish and edit published posts (create them with `ampost post`)",
  analytics: "post metrics, account totals and followers",
  webhooks: "send post and account events to your URL",
};
