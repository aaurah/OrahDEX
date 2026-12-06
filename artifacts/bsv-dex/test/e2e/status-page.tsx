import React from "react";
import { createRoot } from "react-dom/client";
import { StatusPage } from "../../src/pages/StatusPage";
import "../../src/index.css";

createRoot(document.getElementById("root")!).render(<StatusPage />);
