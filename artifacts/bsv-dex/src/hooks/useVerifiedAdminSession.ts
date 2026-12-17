import { useEffect, useState } from "react";
import { API_BASE } from "@/lib/api";
import { useAdminAuthStore } from "@/store/useAdminAuthStore";

export function useVerifiedAdminSession() {
  const isAuthenticated = useAdminAuthStore((state) => state.isAuthenticated);
  const [isVerifiedAdmin, setIsVerifiedAdmin] = useState(false);

  useEffect(() => {
    let active = true;
    setIsVerifiedAdmin(false);

    // Admin sessions live in an HttpOnly cookie, so there is no client token to
    // check. Without a stored login there is nothing to verify: stay false.
    if (!isAuthenticated) {
      return () => {
        active = false;
      };
    }

    const verify = async () => {
      try {
        const response = await fetch(`${API_BASE}/admin/auth/session`, {
          credentials: "include",
          cache: "no-store",
        });
        if (active) setIsVerifiedAdmin(response.ok);
      } catch {
        if (active) setIsVerifiedAdmin(false);
      }
    };

    void verify();
    const intervalId = window.setInterval(() => void verify(), 60_000);

    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [isAuthenticated]);

  return isVerifiedAdmin;
}
