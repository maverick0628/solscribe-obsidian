#!/bin/sh
# Synthetic certificates only. Trust is scoped to the child Node process.
set -eu
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$fixture/ca.key" -out "$fixture/ca.crt" -days 1 -subj "/CN=Synthetic SolScribe Test CA" -addext "basicConstraints=critical,CA:TRUE" >/dev/null 2>&1
for name in trusted wronghost; do
	openssl req -new -newkey rsa:2048 -nodes -keyout "$fixture/$name.key" -out "$fixture/$name.csr" -subj "/CN=fixture" >/dev/null 2>&1
	if [ "$name" = trusted ]; then
		echo 'subjectAltName=IP:127.0.0.1' > "$fixture/$name.ext"
	else
		echo 'subjectAltName=DNS:wrong.example.invalid' > "$fixture/$name.ext"
	fi
	openssl x509 -req -in "$fixture/$name.csr" -CA "$fixture/ca.crt" -CAkey "$fixture/ca.key" -CAcreateserial -out "$fixture/$name.crt" -days 1 -extfile "$fixture/$name.ext" >/dev/null 2>&1
done
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$fixture/untrusted.key" -out "$fixture/untrusted.crt" -days 1 -subj "/CN=fixture" -addext "subjectAltName=IP:127.0.0.1" >/dev/null 2>&1
esbuild scripts/harness-tls.ts --bundle --platform=node --format=cjs --alias:obsidian=./scripts/obsidian-stub.ts --outfile="$fixture/harness.cjs" --log-level=warning
FIXTURE="$fixture" NODE_EXTRA_CA_CERTS="$fixture/ca.crt" node "$fixture/harness.cjs"
