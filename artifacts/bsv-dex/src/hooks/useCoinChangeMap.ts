import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { buildCoinChangeMap } from "@/lib/marketChange";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export function useCoinChangeMap(enabled = true) {
  const { data } = useQuery<unknown>({
    queryKey: ["coins-all-sources"],
    queryFn: async () => {
      const response = await fetch(`${BASE}/api/coins/all-sources`);
      if (!response.ok) throw new Error("Failed to load coin change data");
      return response.json();
    },
    enabled,
    staleTime: 90_000,
    refetchInterval: enabled ? 120_000 : false,
  });

  return useMemo(() => buildCoinChangeMap(data), [data]);
}
