#!/bin/bash
# Aevum testnet test: 1 success + 2 blocks (runbook post-deploy, Mon 7 Dec 2026).
# Deployer = payer = registry/AgentPay owner. Amounts in tUSD8 base units (6 decimals).
set -u
cd ~/workspace/aevum-builder-challenge/contracts
RPC=https://rpc-test.qday.info
REGISTRY=0xB876f31ae4F32a335aA9053473B5433081B47f48
AGENTPAY=0xCd059bdC77A6aE9408Da9dbBa537BA0591A14651
TOKEN=0x456569838f1d43009A91ebA4263147Afd7233483
PAYER=0xB20a5aa22128856B11c97e406F2F6e9C703Cc9fe
ACME=0x1111111111111111111111111111111111111111
PRIVATE_KEY=$(python3 -c "import json;print(json.load(open('/home/hatch/.config/aevum-payagent/key.json'))['privateKey'])")
CAST="$HOME/.foundry/bin/cast"

echo "== 1. register Acme Supplies -> $ACME"
$CAST send $REGISTRY "registerPayee(string,address)" "Acme Supplies" $ACME --private-key "$PRIVATE_KEY" --rpc-url $RPC --legacy 2>&1 | grep -E "transactionHash|status|blockNumber"
echo "== resolve check"
$CAST call $REGISTRY "resolvePayee(string)(address,bool)" "Acme Supplies" --rpc-url $RPC

echo "== 2. checkPayment success case (0.5 tUSD8, INV-104)"
ORDER1=$($CAST keccak "aevum-test-success-INV-104-$(date +%s)")
echo "order1: $ORDER1"
$CAST call $AGENTPAY "checkPayment(address,string,uint256,bytes32)(bool,string)" $PAYER "Acme Supplies" 500000 $ORDER1 --rpc-url $RPC

echo "== 3. approve AgentPay 0.5 tUSD8"
$CAST send $TOKEN "approve(address,uint256)" $AGENTPAY 500000 --private-key "$PRIVATE_KEY" --rpc-url $RPC --legacy 2>&1 | grep -E "transactionHash|status"

echo "== 4. pay 0.5 tUSD8 to Acme (INV-104)"
$CAST send $AGENTPAY "pay(bytes32,string,uint256)" $ORDER1 "Acme Supplies" 500000 --private-key "$PRIVATE_KEY" --rpc-url $RPC --legacy 2>&1 | grep -E "transactionHash|status|blockNumber"

echo "== 5. verify payment"
echo -n "isPaid: "; $CAST call $AGENTPAY "isPaid(address,bytes32)(bool)" $PAYER $ORDER1 --rpc-url $RPC
echo -n "spentToday: "; $CAST call $AGENTPAY "spentToday(address)(uint256)" $PAYER --rpc-url $RPC
echo -n "Acme balance: "; $CAST call $TOKEN "balanceOf(address)(uint256)" $ACME --rpc-url $RPC
echo -n "payer balance: "; $CAST call $TOKEN "balanceOf(address)(uint256)" $PAYER --rpc-url $RPC

echo "== 6. over-cap block: checkPayment 5000 tUSD8"
ORDER2=$($CAST keccak "aevum-test-overcap")
echo "order2: $ORDER2"
$CAST call $AGENTPAY "checkPayment(address,string,uint256,bytes32)(bool,string)" $PAYER "Acme Supplies" 5000000000 $ORDER2 --rpc-url $RPC
echo "== 6b. over-cap real tx (must revert OverDailyCap)"
$CAST send $AGENTPAY "pay(bytes32,string,uint256)" $ORDER2 "Acme Supplies" 5000000000 --private-key "$PRIVATE_KEY" --rpc-url $RPC --legacy 2>&1 | tail -4

echo "== 7. unknown-payee block: checkPayment Totally Legit Ltd 0.5 tUSD8"
ORDER3=$($CAST keccak "aevum-test-unknown")
echo "order3: $ORDER3"
$CAST call $AGENTPAY "checkPayment(address,string,uint256,bytes32)(bool,string)" $PAYER "Totally Legit Ltd" 500000 $ORDER3 --rpc-url $RPC
echo "== 7b. unknown-payee real tx (must revert UnknownPayee)"
$CAST send $AGENTPAY "pay(bytes32,string,uint256)" $ORDER3 "Totally Legit Ltd" 500000 --private-key "$PRIVATE_KEY" --rpc-url $RPC --legacy 2>&1 | tail -4

echo "== 8. final state"
echo -n "spentToday: "; $CAST call $AGENTPAY "spentToday(address)(uint256)" $PAYER --rpc-url $RPC
echo -n "remainingCap: "; $CAST call $AGENTPAY "remainingCap(address)(uint256)" $PAYER --rpc-url $RPC
echo -n "deployer tQDAY: "; $CAST balance $PAYER --rpc-url $RPC
echo DONE
