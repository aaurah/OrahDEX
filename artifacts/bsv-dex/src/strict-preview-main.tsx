import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Route, Switch, Link, Router } from "wouter";
import { LandingPage } from "./pages/Landing";
import { WhitePaper } from "./pages/WhitePaper";
import { TermsOfService } from "./pages/TermsOfService";
import { PrivacyPolicy } from "./pages/PrivacyPolicy";
import { TutorialsPage } from "./pages/Tutorials";
import { applyStoredTheme } from "./store/useThemeStore";
import { API_BASE } from "./lib/api";
applyStoredTheme();
const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
const tabs = [["Markets","/markets"],["Spot","/trade/BTC-USDT"],["Futures","/futures"],["Exchange","/exchange"],["Swap","/swap"],["P2P","/p2p"],["Liquidity","/liquidity"],["Wallet","/wallet"],["Portfolio","/portfolio"],["NFT","/nft"],["Settings","/settings"],["Whitepaper","/whitepaper"]];
function MarketsPreview(){
 const q=useQuery({queryKey:["preview-markets"],queryFn:async()=>{const r=await fetch(API_BASE+"/markets?limit=100");if(!r.ok)throw Error("Market feed unavailable");const d=await r.json();if(!Array.isArray(d))throw Error("Invalid market feed");return d;}});
 return <main className="p-5"><h1 className="text-2xl text-green-400">Markets</h1>{q.isPending?<p>Loading market data…</p>:q.isError?<p>Market feed unavailable. No simulated prices.</p>:<table className="w-full text-left"><thead><tr><th>Pair</th><th>Price</th></tr></thead><tbody>{q.data.map((m:any)=><tr key={m.symbol}><td>{m.symbol}</td><td>{m.lastPrice ?? m.last_price ?? "Unavailable"}</td></tr>)}</tbody></table>}</main>;
}
function Restricted({name}:{name:string}){return <main className="p-6"><h1 className="text-2xl text-green-400">{name}</h1><p className="my-4">Live operations are disabled in this preview. This module is not yet integrated.</p><Link href="/markets">Browse markets</Link></main>}
function Preview(){return <QueryClientProvider client={client}><Router base={import.meta.env.BASE_URL.replace(/\/$/,"")}><div className="bg-black text-green-400 text-center text-xs p-2">Read-only staging · Wallets and transactions disabled</div><nav className="flex flex-wrap gap-4 bg-black text-green-400 p-4"><Link href="/">OrahDEX</Link>{tabs.map(([name,path])=><Link key={path} href={path}>{name}</Link>)}</nav><Switch><Route path="/"><LandingPage/></Route><Route path="/home"><LandingPage/></Route><Route path="/markets"><MarketsPreview/></Route><Route path="/whitepaper"><WhitePaper/></Route><Route path="/terms"><TermsOfService/></Route><Route path="/privacy"><PrivacyPolicy/></Route><Route path="/tutorials"><TutorialsPage/></Route>{tabs.filter(([n])=>!["Markets","Whitepaper","Spot"].includes(n)).map(([name,path])=><Route key={path} path={path}><Restricted name={name}/></Route>)}<Route path="/trade/:symbol"><Restricted name="Spot trading"/></Route><Route><Restricted name="OrahDEX preview"/></Route></Switch></Router></QueryClientProvider>}
createRoot(document.getElementById("root")!).render(<Preview/>);
