import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart } from "../../src/components/trading/Chart";
import { TooltipProvider } from "../../src/components/ui/tooltip";
import "../../src/index.css";

const external = new URLSearchParams(location.search).get("mode") === "external";
const fallback = [{ time: Math.floor(Date.now() / 3600000) * 3600,
  open: 0.00000167, high: 0.00000167, low: 0.00000167, close: 0.00000167, volume: 0 }];
function Fixture() {
  const [data, setData] = useState(fallback);
  const [source, setSource] = useState("");
  const [loading, setLoading] = useState(external);
  async function refresh() {
    setLoading(true);
    const response = await fetch("/api/markets/A8%2FETH/candles?interval=1h&limit=200");
    setData(await response.json());
    setSource(response.headers.get("X-Candle-Source") ?? "");
    setLoading(false);
  }
  useEffect(() => { if (external) void refresh(); }, []);
  return <TooltipProvider>
    {external && <button onClick={refresh}>Refresh fixture</button>}
    <div style={{ height: 600 }}>
      <Chart symbol="A8/ETH" interval="1h" disableAutoInterval range="1D"
        livePrice={0.00000167} data={data} externalDataOnly={external}
        externalDataLoading={loading} confirmedTradesOnly={external && source === "orahdex-confirmed-fills"}
        dataSourceLabel={external ? source === "orahdex-confirmed-fills" ? "OrahDEX confirmed fills" : "Online reference" : undefined} />
    </div>
  </TooltipProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
