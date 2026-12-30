/**
 * Real loopback TLS through the headless requestUrl stub. test-tls.sh generates a
 * throwaway CA and certificates and configures trust for this Node process only.
 * This does not test Electron's or iOS's certificate store.
 */
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SolScribeClient } from "../src/api";

const key = "synthetic-read-key";
async function check(dir: string, name: string, shouldPass: boolean): Promise<void> {
	let authenticated = 0;
	const server = createServer({
		cert: readFileSync(join(dir, name + ".crt")),
		key: readFileSync(join(dir, name + ".key")),
	}, (req, res) => {
		if (req.headers["x-api-key"] === key) authenticated++;
		res.end('{"status":"ok","version":"fixture"}');
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Loopback fixture did not bind.");
		const client = new SolScribeClient(() => ({ serverUrl: "127.0.0.1:" + address.port, apiKey: key }));
		let passed = false;
		let detail = "";
		try {
			passed = (await client.health()).version === "fixture";
		} catch (error) {
			detail = String(error);
		}
		if (passed !== shouldPass || authenticated !== (shouldPass ? 1 : 0) ||
			(!shouldPass && !detail.includes("certificate verification failed"))) {
			throw new Error("Unexpected " + name + " TLS result: " + detail + "; authenticated requests: " + authenticated);
		}
		console.log("PASS: " + name + (shouldPass ? " certificate authenticates" : " certificate rejected before server receives API key"));
	} finally {
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function main(): Promise<void> {
	const dir = process.env["FIXTURE"];
	if (!dir) throw new Error("Run npm run harness:tls to generate isolated TLS fixtures.");
	await check(dir, "trusted", true);
	await check(dir, "untrusted", false);
	await check(dir, "wronghost", false);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
