/**
 * Where the browser reads Binance market data from, in the order it tries them.
 *
 * Some ISP resolvers sinkhole stream.binance.com (Jio answers with an address of
 * its own). The TCP connect to that address never completes, so nothing errors:
 * a WebSocket sits in CONNECTING for good, the reconnect logic never runs, and
 * the price cards keep their loading skeletons - the same face as a dead feed.
 * Binance's market-data-only mirror is a different name and is not on those
 * lists, so it goes first and the main host stays behind it for any network that
 * treats the two the other way round. Both carry the same public streams.
 */
export const BINANCE_WS_HOSTS = [
  'wss://data-stream.binance.vision',
  'wss://stream.binance.com:9443',
];

/**
 * How long a socket may sit in CONNECTING before it is given up on and the next
 * host gets a turn. A sinkholed connect has no error to wait for.
 */
export const BINANCE_WS_OPEN_TIMEOUT_MS = 4000;

/**
 * The same split for the REST API (the auth page's chart history). The mirror
 * serves the public market-data endpoints, klines included, with open CORS;
 * api.binance.com hangs on the same networks that sinkhole the stream host.
 */
export const BINANCE_REST_HOSTS = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
];

/**
 * How long one klines request may take before the next host is tried. Longer than
 * the socket timeout: this one carries a real response, which on a slow phone
 * connection can take a few seconds, and only a sinkholed host should be cut off.
 */
export const BINANCE_REST_TIMEOUT_MS = 6000;
