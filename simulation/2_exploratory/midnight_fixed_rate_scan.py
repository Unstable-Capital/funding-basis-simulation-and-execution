"""Scan Morpho Midnight (fixed-rate, fixed-term) USDC order books on Ethereum and Base for
WBTC/cbBTC/wstETH/WETH collateral: best borrow rate per maturity, bid depth, units outstanding."""
import json, subprocess, time, urllib.parse, sys
ALLOWED={1:{'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599':'WBTC','0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf':'cbBTC','0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0':'wstETH','0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2':'WETH'},
         8453:{'0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf':'cbBTC','0x4200000000000000000000000000000000000006':'WETH','0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452':'wstETH'}}
USDC={1:'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',8453:'0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'}
def get(url, soft=False):
    for i in range(4):
        r=json.loads(subprocess.check_output(['curl','-s','--max-time','60',url]))
        if 'error' not in r: return r
        if r['error'].get('code') in ('MARKET_NOT_FOUND',) or soft: return {'data': {}}
        time.sleep(2)
    raise SystemExit(f"{url}: {r}")
now=time.time(); rows=[]
for ch in (1,8453):
    cur=None; books=[]
    while True:
        u=f"https://api.morpho.org/v0/midnight/books?chain_ids={ch}&loan_tokens={USDC[ch]}&sort=maturity&limit=20"+(f"&cursor={urllib.parse.quote(cur)}" if cur else '')
        r=get(u); books+=r['data']; cur=r.get('cursor')
        if not cur or not r['data']: break
    print(f"chain {ch}: {len(books)} active USDC books", file=sys.stderr)
    for b in books:
        cols=[(ALLOWED[ch][c['token'].lower()],int(c['lltv'])/1e16) for c in b['collaterals'] if c['token'].lower() in ALLOWED[ch]]
        if not cols: continue
        ttm=b['maturity']-now
        if b['bids']:
            full=get(f"https://api.morpho.org/v0/midnight/books/{b['market_id']}/bids?depth=500")['data']
            bids=full['bids'] if isinstance(full,dict) and 'bids' in full else full
        else:
            bids=[]
        depth=sum(int(x['assets']) for x in bids)/1e6
        best=max((int(x['price']) for x in bids),default=None)
        rate=(1/(best/1e18)-1)*365*86400/ttm*100 if best else None
        st=get(f"https://api.morpho.org/v0/midnight/markets/{b['market_id']}/state", soft=True)['data'] or {'total_units':'0'}
        rows.append(dict(chain=ch,col='+'.join(f"{n}@{l:.1f}" for n,l in cols),ncol=len(b['collaterals']),maturity=time.strftime('%Y-%m-%d',time.gmtime(b['maturity'])),days=ttm/86400,rate=rate,depth=depth,outstanding=int(st['total_units'])/1e6,fee=st.get('current_settlement_fee_cbp'),cfee=st.get('continuous_fee_rate'),id=b['market_id']))
json.dump(rows,open('midnight_rows.json','w'))
print(f"{'chain':6}{'collateral@LLTV':22}{'#col':>5}{'maturity':>12}{'days':>6}{'best borrow':>12}{'bid depth $':>13}{'outstanding $':>14}{'fee cbp':>8}")
rs=lambda r: '-' if r['rate'] is None else '%.2f%%' % r['rate']
for r in sorted(rows,key=lambda r:(r['chain'],r['col'],r['maturity'])):
    print(f"{r['chain']:<6}{r['col']:22}{r['ncol']:5}{r['maturity']:>12}{r['days']:6.0f}{rs(r):>12}{r['depth']:13,.0f}{r['outstanding']:14,.0f}{str(r['fee']):>8}  {r['id'][:10]}")
