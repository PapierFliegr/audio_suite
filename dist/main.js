import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHub } from "./server.js";
import { Store } from "./store.js";
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lan = process.argv.includes("--lan");
const port = Number(process.env.PORT ?? 4700);
const dataDir = path.resolve(process.env.DM_HUB_DATA ??
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "dm-hub"));
try {
    const store = await Store.open(dataDir, path.join(appDir, "starter"));
    const server = createHub(store, path.join(appDir, "public"));
    server.on("error", (error) => {
        if (error.code === "EADDRINUSE") {
            console.error(`Port ${port} is already in use. The hub may already be running. To use another port: PORT=4800 npm start`);
        }
        else {
            console.error(error.message);
        }
        process.exit(1);
    });
    server.listen(port, lan ? "0.0.0.0" : "127.0.0.1", () => {
        console.log(`DM Hub is running.\n\n  On this computer:  http://localhost:${port}`);
        if (lan) {
            const addresses = Object.values(os.networkInterfaces())
                .flat()
                .filter((a) => a && a.family === "IPv4" && !a.internal);
            for (const a of addresses)
                console.log(`  Phone or tablet:   http://${a.address}:${port}`);
            console.log("\nAnyone on this network can control the hub while it runs like this.");
        }
        else {
            console.log("\nTo use a phone or tablet too, start it with: npm run start:lan");
        }
        console.log(`\nYour sounds are stored in ${dataDir}\nPress Ctrl+C to stop.`);
    });
    const quit = async () => {
        await store.flush();
        process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
}
catch (error) {
    console.error(error.message);
    process.exit(1);
}
