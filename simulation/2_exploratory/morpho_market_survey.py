"""Survey listed Morpho Blue markets on all chains: BTC/ETH collateral -> stablecoin debt,
ranked by LLTV then available liquidity. Writes morpho_all.json to the working directory."""
import json, subprocess, sys
BTC = ('BTC',)
ETH = ('ETH',)
STABLE = ('USDC','USDT','USD₮0','USDE','DAI','USDS','PYUSD','RLUSD','FRXUSD','USDH','USD0','GHO','USDTB','AUSD','USDBC','DOLA','CRVUSD','LVLUSD')
q = '''query($skip:Int){ markets(first:1000, skip:$skip, where:{listed:true}){ items{ marketId lltv morphoBlue{chain{id network}} loanAsset{symbol} collateralAsset{symbol}
 state{ supplyAssetsUsd borrowAssetsUsd liquidityAssetsUsd supplyApy borrowApy } } pageInfo{countTotal} } }'''
items, skip = [], 0
while True:
    body = json.dumps({'query': q, 'variables': {'skip': skip}})
    r = json.loads(subprocess.check_output(['curl','-s','--max-time','90','https://blue-api.morpho.org/graphql','-H','content-type: application/json','-d',body]))
    if 'errors' in r: print(r['errors']); sys.exit(1)
    page = r['data']['markets']['items']; items += page; skip += len(page)
    if len(page) < 1000: break
json.dump(items, open('morpho_all.json','w'))
rows = []
for m in items:
    c = ((m['collateralAsset'] or {}).get('symbol') or '').upper(); l = m['loanAsset']['symbol'].upper(); s = m['state'] or {}
    kind = 'BTC' if 'BTC' in c else 'ETH' if 'ETH' in c else None
    if not kind or not any(x in l for x in STABLE): continue
    if (s.get('supplyAssetsUsd') or 0) < 5e5: continue
    rows.append((kind, int(m['lltv'])/1e16, (s.get('liquidityAssetsUsd') or 0)/1e6, (s.get('supplyAssetsUsd') or 0)/1e6, (s.get('borrowAssetsUsd') or 0)/1e6, (s.get('borrowApy') or 0)*100, m['morphoBlue']['chain']['network'], m['collateralAsset']['symbol'], m['loanAsset']['symbol'], m['marketId']))
for kind in ('BTC','ETH'):
    print(f"\n=== {kind} collateral → stablecoin (Morpho, listed, supply ≥ $0.5M), sorted by LLTV then available ===")
    print(f"{'chain':10}{'collateral':12}{'loan':9}{'LLTV':>6}{'avail$M':>9}{'supply$M':>10}{'borrow$M':>10}{'borAPY':>8}")
    for r in sorted([r for r in rows if r[0]==kind], key=lambda r:(-r[1], -r[2]))[:25]:
        print(f"{r[6][:9]:10}{r[7][:11]:12}{r[8][:8]:9}{r[1]:6.1f}{r[2]:9.1f}{r[3]:10.1f}{r[4]:10.1f}{r[5]:8.2f}")
print('\ntotal markets fetched:', len(items))
