import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { AppState, Platform, Text, TouchableOpacity, View } from "react-native";
import * as Network from "expo-network";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { queryClient } from "@/lib/query-client";
import { Colors } from "@/constants/colors";

const ConnectionContext = createContext({ offline: false, retry: async () => {} });

export function ConnectionProvider({ children }: { children: React.ReactNode }) {
  const [offline, setOffline] = useState(false);
  const update = useCallback((state: Network.NetworkState) => {
    // An unknown reachability result is not proof that the network is offline.
    const disconnected = state.isConnected === false || state.isInternetReachable === false;
    setOffline(disconnected);
    onlineManager.setOnline(!disconnected);
  }, []);
  const retry = useCallback(async () => {
    const state = await Network.getNetworkStateAsync();
    update(state);
    if (state.isConnected !== false && state.isInternetReachable !== false) {
      await queryClient.refetchQueries({ type: "active" });
    }
  }, [update]);
  useEffect(() => {
    void Network.getNetworkStateAsync().then(update).catch(() => {});
    const network = Network.addNetworkStateListener(update);
    const app = AppState.addEventListener("change", (state) => {
      if (Platform.OS !== "web") focusManager.setFocused(state === "active");
      if (state === "active") void retry().catch(() => {});
    });
    return () => { network.remove(); app.remove(); };
  }, [retry, update]);
  return <ConnectionContext.Provider value={{ offline, retry }}>{children}</ConnectionContext.Provider>;
}

export const useConnection = () => useContext(ConnectionContext);

export function ConnectionBanner() {
  const { offline, retry } = useConnection();
  const insets = useSafeAreaInsets();
  if (!offline) return null;
  return (
    <View accessibilityRole="alert" style={{ position: "absolute", top: Platform.OS === "web" ? 67 : insets.top, left: 12, right: 12, zIndex: 200, backgroundColor: Colors.dark.card, borderColor: Colors.dark.sell, borderWidth: 1, borderRadius: 12, padding: 12 }}>
      <Text style={{ color: Colors.dark.text }}>Offline — displayed data may be out of date.</Text>
      <TouchableOpacity testID="retry-connection" accessibilityRole="button" onPress={() => void retry().catch(() => {})} style={{ paddingTop: 8 }}>
        <Text style={{ color: Colors.dark.primary }}>Retry connection</Text>
      </TouchableOpacity>
    </View>
  );
}
