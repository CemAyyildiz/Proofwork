import net from "node:net";
import type { Sql } from "postgres";
import { log } from "@/lib/logger";

/**
 * How long a database connection may stay silent, no byte either way, before it is
 * cut. postgres-js has no query timeout of its own: when the pooler between the app
 * and Postgres stalls mid-query (Supabase's shared Supavisor did, on mainnet, on
 * 2026-12-22 for ten minutes), the query waits for an answer that never comes, its
 * connection stays busy for good, and once the pool's few connections are all stuck
 * every request on that server instance waits until the platform kills it.
 *
 * Above every silence the app means: the 20 s an advisory lock may wait
 * (ADVISORY_LOCK_TIMEOUT) and the 30 s statement timeout the role carries (0023),
 * after which Postgres answers with an error. Silence past both is a dead line. The
 * cut fails the query with a connection error, and the pool opens a fresh connection
 * for the next one.
 */
export const DB_SILENCE_MS = 35_000;

/**
 * Opens the TCP connection for postgres-js, with the silence limit on it. Handed back
 * at once, still connecting: postgres-js writes into it (buffered until it connects),
 * keeps its own connect_timeout and error handling, and upgrades it to TLS itself.
 * Bytes through the TLS layer still count as activity on this socket, and destroying
 * it closes the TLS layer above it.
 */
export function dbSocket(options: { host: string[]; port: number[] }, silenceMs = DB_SILENCE_MS): net.Socket {
  const host = options.host[0] ?? "localhost";
  const port = options.port[0] ?? 5432;
  const socket = net.connect(port, host);
  // postgres-js reads the host back for the TLS server name.
  Object.assign(socket, { host, port });
  // Closed without an error: postgres-js then fails the waiting query and frees the connection in one step.
  // With one, a query sent between the socket's "error" and "close" events is lost and waits forever.
  const cut = () => {
    log.warn("database connection silent; closed", { silenceMs });
    socket.destroy();
  };
  socket.setTimeout(silenceMs);
  socket.on("timeout", cut);
  // For TLS, postgres-js strips every listener off this socket before it wraps it: the limit is put back.
  const removeAll = socket.removeAllListeners.bind(socket);
  socket.removeAllListeners = (event?: string | symbol) => {
    if (event === undefined) removeAll();
    else removeAll(event);
    if (!socket.destroyed && !socket.listeners("timeout").includes(cut)) socket.on("timeout", cut);
    return socket;
  };
  return socket;
}

/**
 * Sends a query outside a transaction only on a connection that waits for no other
 * answer. By default postgres-js sends more on a busy one once all are in use. A query
 * with parameters goes out in two parts (Parse, then Bind once the server has described
 * it), and a transaction-mode pooler may take the server connection back when the
 * earlier query is answered: the second part can then reach another server connection,
 * and the query never finishes. The home page reads more at once than the pool has
 * connections.
 *
 * `onexecute` is postgres-js's own hook, outside its types: a falsy answer marks the
 * connection full until the query is done. `begin` passes its own through here to
 * reserve the connection, so it must win. `max_pipeline: 0` is no substitute: it skips
 * that hook, and every transaction then fails with UNSAFE_TRANSACTION.
 */
export function oneQueryPerConnection<T extends Pick<Sql, "unsafe">>(client: T): T {
  const send = client.unsafe as (query: string, args: unknown[], options: object) => unknown;
  const unsafe = (query: string, args: unknown[] = [], options: object = {}) => send(query, args, { onexecute: () => false, ...options });
  return Object.assign(client, { unsafe });
}
