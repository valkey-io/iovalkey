import { defaults, noop } from "./lodash";
import { Callback } from "../types";
import Debug from "./debug";

/**
 * Convert a buffer to string, supports buffer array
 *
 * @example
 * ```js
 * const input = [Buffer.from('foo'), [Buffer.from('bar')]]
 * const res = convertBufferToString(input, 'utf8')
 * expect(res).to.eql(['foo', ['bar']])
 * ```
 */
export function convertBufferToString(value: any, encoding?: BufferEncoding) {
  if (value instanceof Buffer) {
    return value.toString(encoding);
  }
  if (Array.isArray(value)) {
    const length = value.length;
    const res = Array(length);
    for (let i = 0; i < length; ++i) {
      res[i] =
        value[i] instanceof Buffer && encoding === "utf8"
          ? value[i].toString()
          : convertBufferToString(value[i], encoding);
    }
    return res;
  }
  return value;
}

/**
 * Convert a list of results to node-style
 *
 * @example
 * ```js
 * const input = ['a', 'b', new Error('c'), 'd']
 * const output = exports.wrapMultiResult(input)
 * expect(output).to.eql([[null, 'a'], [null, 'b'], [new Error('c')], [null, 'd'])
 * ```
 */
export function wrapMultiResult(arr: unknown[] | null): unknown[][] | null {
  // When using WATCH/EXEC transactions, the EXEC will return
  // a null instead of an array
  if (!arr) {
    return null;
  }
  const result: unknown[][] = [];
  const length = arr.length;
  for (let i = 0; i < length; ++i) {
    const item = arr[i];
    if (item instanceof Error) {
      result.push([item]);
    } else {
      result.push([null, item]);
    }
  }
  return result;
}

/**
 * Detect if the argument is a int
 * @example
 * ```js
 * > isInt('123')
 * true
 * > isInt('123.3')
 * false
 * > isInt('1x')
 * false
 * > isInt(123)
 * true
 * > isInt(true)
 * false
 * ```
 */
export function isInt(value: any): value is string {
  const x = parseFloat(value);
  return !isNaN(value) && (x | 0) === x;
}

/**
 * Pack an array to an Object
 *
 * @example
 * ```js
 * > packObject(['a', 'b', 'c', 'd'])
 * { a: 'b', c: 'd' }
 * ```
 */
export function packObject(array: any[]): Record<string, any> {
  const result = {};
  const length = array.length;

  for (let i = 1; i < length; i += 2) {
    result[array[i - 1]] = array[i];
  }

  return result;
}

/**
 * Return a callback with timeout
 */
export function timeout<T>(
  callback: Callback<T>,
  timeout: number
): Callback<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run: Callback<T> = function () {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      callback.apply(this, arguments);
    }
  };
  timer = setTimeout(run, timeout, new Error("timeout"));
  return run;
}

/**
 * Convert an object to an array
 * @example
 * ```js
 * > convertObjectToArray({ a: '1' })
 * ['a', '1']
 * ```
 */
export function convertObjectToArray<T>(
  obj: Record<string, T>
): (string | T)[] {
  const result: (string | T)[] = [];
  const keys = Object.keys(obj); // Object.entries requires node 7+

  for (let i = 0, l = keys.length; i < l; i++) {
    result.push(keys[i], obj[keys[i]]);
  }
  return result;
}

/**
 * Convert a map to an array
 * @example
 * ```js
 * > convertMapToArray(new Map([[1, '2']]))
 * [1, '2']
 * ```
 */
export function convertMapToArray<K, V>(map: Map<K, V>): (K | V)[] {
  const result: Array<K | V> = [];
  let pos = 0;
  map.forEach(function (value, key) {
    result[pos] = key;
    result[pos + 1] = value;
    pos += 2;
  });
  return result;
}

/**
 * Convert a non-string arg to a string
 */
export function toArg(arg: any): string {
  if (arg === null || typeof arg === "undefined") {
    return "";
  }
  return String(arg);
}

/**
 * Optimize error stack
 *
 * @param error actually error
 * @param friendlyStack the stack that more meaningful
 * @param filterPath only show stacks with the specified path
 */
export function optimizeErrorStack(
  error: Error,
  friendlyStack: string,
  filterPath: string
) {
  const stacks = friendlyStack.split("\n");
  let lines = "";
  let i: number;
  for (i = 1; i < stacks.length; ++i) {
    if (stacks[i].indexOf(filterPath) === -1) {
      break;
    }
  }
  for (let j = i; j < stacks.length; ++j) {
    lines += "\n" + stacks[j];
  }
  if (error.stack) {
    const pos = error.stack.indexOf("\n");
    error.stack = error.stack.slice(0, pos) + lines;
  }
  return error;
}

const DATABASE_URL_PROTOCOLS = new Set([
  "redis:",
  "rediss:",
  "valkey:",
  "valkeys:",
]);

/**
 * Parse a Redis or Valkey protocol URL.
 */
export function parseURL(url: string): Record<string, unknown> {
  if (isInt(url)) {
    return { port: url };
  }
  if (url[0] === "/") {
    return { path: url };
  }

  const hasProtocol = /^[a-z][a-z\d+.-]*:\/\//i.test(url);
  const parsed = new URL(hasProtocol ? url : `redis://${url}`);
  const result: Record<string, unknown> = {};

  if (parsed.username || parsed.password) {
    result.username = decodeURIComponent(parsed.username);
    result.password = decodeURIComponent(parsed.password);
  }

  if (parsed.pathname.length > 1) {
    if (DATABASE_URL_PROTOCOLS.has(parsed.protocol)) {
      result.db = parsed.pathname.slice(1);
    } else {
      result.path = parsed.pathname;
    }
  }

  if (parsed.hostname) {
    result.host = parsed.hostname.replace(/^\[|\]$/g, "");
  }
  if (parsed.port) {
    result.port = parsed.port;
  }

  const options = Object.fromEntries(parsed.searchParams);
  if (options.tls === "") {
    // An empty value would override the scheme and turn off TLS
    delete options.tls;
  }
  if (typeof options.family === "string") {
    const intFamily = Number.parseInt(options.family, 10);
    if (!Number.isNaN(intFamily)) {
      result.family = intFamily;
    }
  }
  defaults(result, options);

  return result;
}

/**
 * Whether a connection URL asks for TLS through its scheme
 */
export function isTLSURL(url: string): boolean {
  return /^(?:rediss|valkeys):\/\//i.test(url);
}

interface TLSOptions {
  port: number;
  host: string;
  [key: string]: any;
}

/**
 * Get a random element from `array`
 */
export function sample<T>(array: T[], from = 0): T {
  const length = array.length;
  if (from >= length) {
    return null;
  }
  return array[from + Math.floor(Math.random() * (length - from))];
}
/**
 * Shuffle the array using the Fisher-Yates Shuffle.
 * This method will mutate the original array.
 */
export function shuffle<T>(array: T[]): T[] {
  let counter = array.length;

  // While there are elements in the array
  while (counter > 0) {
    // Pick a random index
    const index = Math.floor(Math.random() * counter);

    // Decrease counter by 1
    counter--;

    // And swap the last element with it
    [array[counter], array[index]] = [array[index], array[counter]];
  }

  return array;
}

/**
 * Error message for connection being disconnected
 */
export const CONNECTION_CLOSED_ERROR_MSG = "Connection is closed.";

export function zipMap<K, V>(keys: K[], values: V[]): Map<K, V> {
  const map = new Map<K, V>();
  keys.forEach((key, index) => {
    map.set(key, values[index]);
  });
  return map;
}

export { Debug, defaults, noop };
