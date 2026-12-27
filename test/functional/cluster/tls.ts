import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import { Cluster } from "../../../lib";
import * as sinon from "sinon";
import * as tls from "tls";
import * as net from "net";

describe("cluster:tls option", () => {
  it("supports tls", (done) => {
    const slotTable = [
      [0, 5460, ["127.0.0.1", 30001]],
      [5461, 10922, ["127.0.0.1", 30002]],
      [10923, 16383, ["127.0.0.1", 30003]],
    ];
    const argvHandler = function (argv) {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }
    };

    new MockServer(30001, argvHandler);
    new MockServer(30002, argvHandler);
    new MockServer(30003, argvHandler);

    // @ts-expect-error
    const stub = sinon.stub(tls, "connect").callsFake((op) => {
      // @ts-expect-error
      expect(op.ca).to.eql("123");
      // @ts-expect-error
      expect(op.port).to.be.oneOf([30001, 30003, 30003]);
      const stream = net.createConnection(op);
      stream.on("connect", (data) => {
        stream.emit("secureConnect", data);
      });
      return stream;
    });

    const cluster = new Cluster(
      [
        { host: "127.0.0.1", port: "30001" },
        { host: "127.0.0.1", port: "30002" },
        { host: "127.0.0.1", port: "30003" },
      ],
      {
        redisOptions: { tls: { ca: "123" } },
      }
    );

    cluster.on("ready", () => {
      expect(cluster.subscriber.subscriber.options.tls).to.deep.equal({
        ca: "123",
      });

      cluster.disconnect();
      stub.restore();
      cluster.on("end", () => done());
    });
  });

  describe("startup node URLs", () => {
    const ports = [30001, 30002, 30003];
    let connections: { [port: number]: number };
    let tlsConnections: { [port: number]: any[] };
    let stub: sinon.SinonStub;
    let cluster: Cluster;

    beforeEach(() => {
      connections = {};
      tlsConnections = {};
      // 30003 is not part of the slot table, and only reached through MOVED.
      const slotTable = [
        [0, 8191, ["127.0.0.1", 30001]],
        [8192, 16383, ["127.0.0.1", 30002]],
      ];
      for (const port of ports) {
        connections[port] = 0;
        tlsConnections[port] = [];
        const server = new MockServer(port, (argv) => {
          if (argv[0] === "cluster" && argv[1] === "SLOTS") {
            return slotTable;
          }
          if (argv[0] === "get" && argv[1] === "foo") {
            return port === 30003
              ? "bar"
              : new Error("MOVED 12182 127.0.0.1:30003");
          }
        });
        server.on("connect", () => connections[port]++);
      }

      // @ts-expect-error
      stub = sinon.stub(tls, "connect").callsFake((op: any) => {
        tlsConnections[op.port].push(op);
        const stream = net.createConnection({ host: op.host, port: op.port });
        stream.on("connect", () => stream.emit("secureConnect"));
        return stream;
      });
    });

    afterEach(() => {
      cluster.disconnect();
      stub.restore();
    });

    async function useCluster(nodes: any[], options = {}) {
      cluster = new Cluster(nodes, options);
      await cluster.subscribe("channel");
      expect(await cluster.get("foo")).to.eql("bar");
      // Served by 30001, which may not have been contacted yet when there are
      // several startup nodes, as connections are lazy.
      await cluster.get("bar");
    }

    function expectTLS(enabled: boolean) {
      for (const port of ports) {
        expect(connections[port]).to.be.above(0);
        expect(tlsConnections[port]).to.have.lengthOf(
          enabled ? connections[port] : 0
        );
      }
      expect(Boolean(cluster.subscriber.subscriber.options.tls)).to.eql(
        enabled
      );
    }

    for (const scheme of ["valkeys", "rediss", "VALKEYS"]) {
      it(`uses TLS for every connection with ${scheme}://`, async () => {
        await useCluster([`${scheme}://127.0.0.1:30001`]);
        expectTLS(true);
      });
    }

    it("uses TLS for every connection when only one node asks for it", async () => {
      await useCluster([
        { host: "127.0.0.1", port: 30001 },
        "valkeys://127.0.0.1:30002",
      ]);
      expectTLS(true);
    });

    it("uses TLS when the URL has an empty tls option", async () => {
      await useCluster(["valkeys://127.0.0.1:30001?tls="]);
      expectTLS(true);
    });

    it("prefers redisOptions.tls", async () => {
      await useCluster(["valkeys://127.0.0.1:30001"], {
        redisOptions: { tls: { ca: "123" } },
      });
      expectTLS(true);
      for (const port of ports) {
        for (const op of tlsConnections[port]) {
          expect(op.ca).to.eql("123");
        }
      }
    });

    it("can be disabled with redisOptions.tls", async () => {
      await useCluster(["valkeys://127.0.0.1:30001"], {
        redisOptions: { tls: null },
      });
      expectTLS(false);
    });

    for (const scheme of ["valkey", "redis"]) {
      it(`does not use TLS with ${scheme}://`, async () => {
        await useCluster([`${scheme}://127.0.0.1:30001`]);
        expectTLS(false);
      });
    }
  });
});
