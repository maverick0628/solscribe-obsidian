/**
 * Real loopback TLS through the headless requestUrl stub. test-tls.sh generates a
 * throwaway CA and certificates and configures trust for this Node process only.
 * This does not test Electron's or iOS's certificate store.
 */
import { createServer } from "node:https";
import { createServer as createHttpServer } from "node:http";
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
		const client = new SolScribeClient(() => ({ serverUrl: "127.0.0.1:" + address.port, apiKey: key, httpConsentOrigin: "" }));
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

async function checkHttp(): Promise<void> {
	let calls = 0;
	const server = createHttpServer((req, res) => {
		if (req.headers["x-api-key"] === key) calls++;
		res.end('{"status":"ok","version":"fixture"}');
	});
	try {
		await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("HTTP loopback fixture did not bind.");
		const origin = "http://127.0.0.1:" + address.port;
		let consent = "";
		const client = new SolScribeClient(() => ({ serverUrl: origin, apiKey: key, httpConsentOrigin: consent }));
		let blocked = false;
		try { await client.health(); } catch { blocked = true; }
		if (!blocked || Number(calls) !== 0) throw new Error("Unapproved HTTP reached transport.");
		consent = origin;
		if ((await client.health()).version !== "fixture" || Number(calls) !== 1) throw new Error("Approved HTTP did not work.");
		console.log("PASS: real loopback HTTP blocks without consent and works with matching origin consent");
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
	await checkHttp();
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
