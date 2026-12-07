import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Switch, Link } from "wouter";
import { LandingPage } from "./pages/Landing";
import { applyStoredTheme } from "./store/useThemeStore";
applyStoredTheme();
const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
function Preview() {
 return <QueryClientProvider client={client}>
 <div className="bg-black text-green-400 text-center text-xs p-2">Read-only staging · Wallets and transactions disabled</div>
 <Switch>
 <Route path="/"><LandingPage /></Route>
 <Route path="/home"><LandingPage /></Route>
 <Route><main className="min-h-screen bg-black text-white p-8"><h1 className="text-2xl text-green-400">OrahDEX preview</h1><p className="my-4">This route is not available in read-only staging yet.</p><Link href="/">Return to OrahDEX</Link></main></Route>
 </Switch></QueryClientProvider>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
