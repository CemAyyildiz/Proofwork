import net from "node:net";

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
  socket.setTimeout(silenceMs, () => socket.destroy(new Error(`database connection silent for ${silenceMs} ms; closed`)));
  return socket;
}
