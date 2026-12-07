#!/bin/bash
# Verify fixed contracts: forge test + new deploy gas measurement (fork only, no real funds).
set -u
cd ~/workspace/aevum-builder-challenge/contracts
export SSL_CERT_FILE=/run/hatch/egress-tls/ca-bundle.pem
export DENO_CERT=/run/hatch/egress-tls/ca-bundle.pem

echo "== start anvil fork"
~/.foundry/bin/anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 8556 --chain-id 44005 > /tmp/anvil-verify.log 2>&1 &
ANVIL_PID=$!
for i in $(seq 1 30); do
  if curl -s -X POST http://127.0.0.1:8556 -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' | grep -q result; then echo "anvil up after ${i}s"; break; fi
  sleep 1
done

echo "== forge test"
~/.foundry/bin/forge test 2>&1 | tail -6

echo "== deploy gas measurement (fork, anvil account #0 test key)"
export PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f3ff80
~/.foundry/bin/forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8556 --broadcast --legacy 2>&1 | grep -E "PayeeRegistry deployed|AgentPay deployed|Estimated total gas|Estimated amount required|ONCHAIN EXECUTION" 

echo "== kill anvil"
kill $ANVIL_PID 2>/dev/null
sleep 2
fuser -k 8556/tcp 2>/dev/null
sleep 1
(curl -s -m 3 -X POST http://127.0.0.1:8556 -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' | grep -q result && echo "anvil STILL UP") || echo "anvil down"
echo DONE
