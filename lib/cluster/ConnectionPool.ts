import { EventEmitter } from "events";
import { sample, Debug, noop, defaults } from "../utils";
import { RedisOptions, getNodeKey, NodeKey, NodeRole } from "./util";
import Redis from "../Redis";

const debug = Debug("cluster:connectionPool");

type NODE_TYPE = "all" | "master" | "slave";

type NodeRecord = {
  redis: Redis;
  endListener: () => void;
  errorListener: (error: unknown) => void;
  availabilityZone?: string | null;
  availabilityZonePromise?: Promise<void>;
};

function parseAvailabilityZone(reply: unknown): string | null {
  if (!Array.isArray(reply)) {
    return null;
  }

  for (let i = 0; i + 1 < reply.length; i += 2) {
    if (reply[i] === "availability_zone") {
      return typeof reply[i + 1] === "string" ? reply[i + 1] : null;
    }
  }

  return null;
}

export default class ConnectionPool extends EventEmitter {
  // master + slave = all
  private nodeRecords: { [key in NODE_TYPE]: { [key: string]: NodeRecord } } = {
    all: {},
    master: {},
    slave: {},
  };

  private specifiedOptions: { [key: string]: any } = {};

  /**
   * Whether nodes use TLS when no `tls` option is given for them
   */
  tlsByDefault = false;

  constructor(private redisOptions) {
    super();
  }

  getNodes(role: NodeRole = "all"): Redis[] {
    const nodeRecords = this.nodeRecords[role];
    return Object.keys(nodeRecords).map((key) => nodeRecords[key]?.redis);
  }

  getInstanceByKey(key: NodeKey): Redis {
    return this.nodeRecords.all[key]?.redis;
  }

  getSampleInstance(role: NodeRole): Redis {
    const keys = Object.keys(this.nodeRecords[role]);
    const sampleKey = sample(keys);
    return this.nodeRecords[role][sampleKey]?.redis;
  }

  getAvailabilityZone(redis: Redis): string | null | undefined {
    const key = getNodeKey(redis.options as RedisOptions);
    return this.nodeRecords.all[key]?.availabilityZone;
  }

  areAvailabilityZonesReady(nodeKeys: NodeKey[]): boolean {
    return nodeKeys.every((key) => {
      const record = this.nodeRecords.all[key];
      return Boolean(record) && record.availabilityZone !== undefined;
    });
  }

  ensureAvailabilityZones(nodeKeys: NodeKey[]): Promise<void> {
    const uniqueKeys = Array.from(new Set(nodeKeys));
    return Promise.all(
      uniqueKeys.map((key) => {
        const record = this.nodeRecords.all[key];
        if (!record) {
          return Promise.reject(
            new Error(`Node ${key} is not in the connection pool`)
          );
        }
        return this.ensureAvailabilityZone(key, record);
      })
    ).then(() => undefined);
  }

  prepareAvailabilityZones(nodes: RedisOptions[]): Promise<void> {
    const nodeKeys = nodes.map((node) => {
      const key = getNodeKey(node);
      if (!this.nodeRecords.all[key]) {
        this.findOrCreate(node, node.readOnly);
      }
      return key;
    });

    return this.ensureAvailabilityZones(nodeKeys);
  }

  /**
   * Find or create a connection to the node
   */
  findOrCreate(redisOptions: RedisOptions, readOnly = false): NodeRecord {
    const key = getNodeKey(redisOptions);
    readOnly = Boolean(readOnly);

    if (this.specifiedOptions[key]) {
      Object.assign(redisOptions, this.specifiedOptions[key]);
    } else {
      this.specifiedOptions[key] = redisOptions;
    }

    let nodeRecord: NodeRecord;
    if (this.nodeRecords.all[key]) {
      nodeRecord = this.nodeRecords.all[key];
      if (nodeRecord.redis.options.readOnly !== readOnly) {
        nodeRecord.redis.options.readOnly = readOnly;
        debug("Change role of %s to %s", key, readOnly ? "slave" : "master");
        nodeRecord.redis[readOnly ? "readonly" : "readwrite"]().catch(noop);
        if (readOnly) {
          delete this.nodeRecords.master[key];
          this.nodeRecords.slave[key] = nodeRecord;
        } else {
          delete this.nodeRecords.slave[key];
          this.nodeRecords.master[key] = nodeRecord;
        }
      }
    } else {
      debug("Connecting to %s as %s", key, readOnly ? "slave" : "master");
      const redis = new Redis(
        defaults(
          {
            // Never try to reconnect when a node is lose,
            // instead, waiting for a `MOVED` error and
            // fetch the slots again.
            retryStrategy: null,
            // Offline queue should be enabled so that
            // we don't need to wait for the `ready` event
            // before sending commands to the node.
            enableOfflineQueue: true,
            readOnly: readOnly,
          },
          redisOptions,
          this.redisOptions,
          { lazyConnect: true, tls: this.tlsByDefault ? true : undefined }
        )
      );
      const endListener = () => {
        this.removeNode(key);
      };
      const errorListener = (error: unknown) => {
        this.emit("nodeError", error, key);
      };
      nodeRecord = { redis, endListener, errorListener };

      this.nodeRecords.all[key] = nodeRecord;
      this.nodeRecords[readOnly ? "slave" : "master"][key] = nodeRecord;

      redis.once("end", endListener);

      this.emit("+node", redis, key);

      redis.on("error", errorListener);
    }

    return nodeRecord;
  }

  /**
   * Replace a stale connection to a node with a fresh one.
   */
  recreate(redisOptions: RedisOptions, readOnly = false): NodeRecord {
    const key = getNodeKey(redisOptions);
    const existing = this.nodeRecords.all[key];

    if (existing) {
      debug("Recreating connection to %s", key);
      existing.redis.removeListener("end", existing.endListener);
      existing.redis.removeListener("error", existing.errorListener);
      delete this.nodeRecords.all[key];
      delete this.nodeRecords.master[key];
      delete this.nodeRecords.slave[key];
      existing.redis.disconnect();
    }

    const replacement = this.findOrCreate(redisOptions, readOnly);
    if (existing) {
      // Notify listeners only after the replacement is registered, so they
      // never observe an empty pool during an atomic replacement.
      this.emit("-node", existing.redis, key);
    }
    return replacement;
  }

  /**
   * Reset the pool with a set of nodes.
   * The old node will be removed.
   */
  reset(nodes: RedisOptions[]): void {
    debug("Reset with %O", nodes);
    const newNodes = {};
    nodes.forEach((node) => {
      const key = getNodeKey(node);

      // Don't override the existing (master) node
      // when the current one is slave.
      if (!(node.readOnly && newNodes[key])) {
        newNodes[key] = node;
      }
    });

    Object.keys(newNodes).forEach((key) => {
      const node = newNodes[key];
      this.findOrCreate(node, node.readOnly);
    });
    Object.keys(this.nodeRecords.all).forEach((key) => {
      if (!newNodes[key]) {
        debug("Disconnect %s because the node does not hold any slot", key);
        this.nodeRecords.all[key].redis.disconnect();
        this.removeNode(key);
      }
    });
  }

  /**
   * Remove a node from the pool.
   */
  private removeNode(key: string): void {
    const { nodeRecords } = this;
    const nodeRecord = nodeRecords.all[key];
    if (nodeRecord) {
      debug("Remove %s from the pool", key);
      nodeRecord.redis.removeListener("end", nodeRecord.endListener);
      nodeRecord.redis.removeListener("error", nodeRecord.errorListener);
      delete nodeRecords.all[key];
      delete nodeRecords.master[key];
      delete nodeRecords.slave[key];

      this.emit("-node", nodeRecord.redis, key);
      if (!Object.keys(nodeRecords.all).length) {
        this.emit("drain");
      }
    }
  }

  private ensureAvailabilityZone(
    key: NodeKey,
    record: NodeRecord
  ): Promise<void> {
    if (record.availabilityZone !== undefined) {
      return Promise.resolve();
    }
    if (record.availabilityZonePromise) {
      return record.availabilityZonePromise;
    }

    record.availabilityZonePromise = record.redis
      .call("hello", "2")
      .then((reply) => {
        record.availabilityZone = parseAvailabilityZone(reply);
        debug(
          "HELLO availability_zone for %s -> %s",
          key,
          record.availabilityZone ?? "unknown"
        );
      })
      .catch((error: Error) => {
        record.availabilityZone = null;
        debug(
          "Cannot fetch HELLO availability_zone for %s: %s",
          key,
          error.message
        );
      });

    return record.availabilityZonePromise;
  }
}
