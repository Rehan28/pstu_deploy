import "dotenv/config";
import express from "express";
import connectDB from "./config/db.js";
import ensureInitialAdmin from "./config/initialAdmin.js";
import { apiAuthGate, withApiPrefix } from "./middleware/authMiddleware.js";
import cors from "cors";
import db from "./db/odm.js";
import path from "path";

import { 
  departmentRoutes,
  officeRoutes,
  supplierRoutes,
  itemRoutes,
  stockInRoutes,
  CurrentStockInRoutes,
  stockOutRoutes,
  CurrentStockOutRoutes,
  deadStockRoutes,
  deadStockRequestRoutes,
  userRoutes,
  categoryRoutes,
  stockHistoryRoutes,
  reportRoutes,
  stockInRequestRoutes // Import matches index.js
} from "./routes/index.js";


import { blockchainRoutes, startBlockchainVerificationJob } from "./block_page.js";

const app = express();
const PORT = process.env.PORT || 5000;

try {
  await connectDB();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

await ensureInitialAdmin();

app.use(withApiPrefix);

app.get("/api/health", (_req, res) => {
  const connected = db.connection.readyState === 1;
  res.status(connected ? 200 : 503).json({
    status: connected ? "ok" : "unavailable",
    db: connected ? "connected" : "disconnected",
  });
});

// Uploaded images stay public (shown with <img>); /api/uploads is the path
// under the site address, /uploads the older one.
app.use(["/api/uploads", "/uploads"], express.static(path.join(process.cwd(), "uploads")));

const corsOptions = process.env.CORS_ORIGIN
  ? {
      origin: process.env.CORS_ORIGIN.includes(",")
        ? process.env.CORS_ORIGIN.split(",").map((o) => o.trim())
        : process.env.CORS_ORIGIN.trim(),
      credentials: true,
    }
  : {};
app.use(cors(corsOptions));
app.use(express.json());

// Every API route below needs a login token, except login and password reset.
app.use("/api", apiAuthGate);

app.use("/api/departments", departmentRoutes);
app.use("/api/offices", officeRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/items", itemRoutes);
app.use("/api/stockins", stockInRoutes);
app.use("/api/currentstockins", CurrentStockInRoutes);
app.use("/api/stockouts", stockOutRoutes);
app.use("/api/currentstockouts", CurrentStockOutRoutes);
app.use("/api/deadstocks", deadStockRoutes);
app.use("/api/deadstockrequests", deadStockRequestRoutes);
app.use("/api/users", userRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/stockhistories", stockHistoryRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/stockInRequest", stockInRequestRoutes); 

app.use("/api/blockchain", blockchainRoutes)

startBlockchainVerificationJob()

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
