const http = require("http");
const fs = require("fs");
const path = require("path");
const env = require("./config/env");
const aiService = require("./services/ai/aiService");
const supabaseClient = require("./services/db/supabaseClient");
const environmentController = require("./controllers/environmentController");
const voiceController = require("./controllers/voiceController");
const routesController = require("./controllers/routesController");
const blindAiUnifiedModel = require("./services/ai/blindAiUnifiedModel");

// Valid frontend application routes (SPA serving)
const VALID_FRONTEND_ROUTES = new Set([
  "/",
  "/preview",
  "/index.html",
  "/public/index.html",
  "/preview.html",
  "/home",
  "/listening",
  "/destinationSearch",
  "/destination-search",
  "/routePreview",
  "/route-preview",
  "/activeNavigation",
  "/active-navigation",
  "/whereAmI",
  "/where-am-i",
  "/describeAround",
  "/describe-around",
  "/obstacleAlert",
  "/obstacle-alert",
  "/crosswalkSafety",
  "/crosswalk-safety"
]);

/**
 * Dependency-free, lightweight HTTP API server for Blind AI Backend
 */
const requestHandler = async (req, res) => {
  // CORS Headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Parse URL & Query
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  let pathname = parsedUrl.pathname;

  // Resolve true route if forwarded via Vercel serverless rewrites or catch-all parameters
  let vercelTarget = null;
  if (req.query) {
    if (req.query.url) vercelTarget = req.query.url;
    else if (req.query.path && typeof req.query.path === "string") vercelTarget = req.query.path;
    else if (Array.isArray(req.query.slug)) vercelTarget = "/api/" + req.query.slug.join("/");
    else if (Array.isArray(req.query.path)) vercelTarget = "/api/" + req.query.path.join("/");
  }
  if (!vercelTarget) {
    vercelTarget = req.headers["x-matched-path"]
      || req.headers["x-vercel-matched-path"]
      || req.headers["x-forwarded-url"]
      || req.headers["x-forwarded-uri"]
      || parsedUrl.searchParams.get("url")
      || parsedUrl.searchParams.get("path");
  }

  if (vercelTarget) {
    pathname = vercelTarget.split("?")[0];
  }

  // JSON helper
  const sendJson = (statusCode, data) => {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(JSON.stringify(data));
    }
  };

  // Helper to read JSON request body
  const readBody = () => new Promise((resolve) => {
    if (req.method === "HEAD" || req.method === "GET") {
      resolve({});
      return;
    }
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({});
      }
    });
  });

  try {
    // 0a. Client-side Vision, OCR, Audio & Navigation JS modules
    const STATIC_JS_MODULES = new Set(["/vision.js", "/ocr.js", "/audio.js", "/navigation.js"]);
    if (STATIC_JS_MODULES.has(pathname) && (req.method === "GET" || req.method === "HEAD")) {
      const fileName = pathname.slice(1);
      const jsCandidates = [
        path.resolve(__dirname, "../../", fileName),
        path.resolve(__dirname, "../", fileName),
        path.resolve(__dirname, "../public/", fileName),
        path.resolve(process.cwd(), fileName),
        path.resolve(process.cwd(), "public", fileName)
      ];
      for (const p of jsCandidates) {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          const jsContent = fs.readFileSync(p, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "public, max-age=60"
          });
          res.end(req.method === "HEAD" ? undefined : jsContent);
          return;
        }
      }
    }

    // 0. Interactive Web Simulator & Valid Frontend Application Routes (SPA)
    if (VALID_FRONTEND_ROUTES.has(pathname) && (req.method === "GET" || req.method === "HEAD")) {
      const candidatePaths = [
        path.resolve(__dirname, "../../index.html"),
        path.resolve(__dirname, "../../preview.html"),
        path.resolve(__dirname, "../index.html"),
        path.resolve(__dirname, "../preview.html"),
        path.resolve(__dirname, "../public/index.html"),
        path.resolve(process.cwd(), "index.html"),
        path.resolve(process.cwd(), "preview.html"),
        path.resolve(process.cwd(), "public/index.html")
      ];
      for (const p of candidatePaths) {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          const html = fs.readFileSync(p, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0"
          });
          if (req.method === "HEAD") {
            res.end();
          } else {
            res.end(html);
          }
          return;
        }
      }
    }

    // Static assets in /docs/ or /riga_road_signs.jpg
    if ((pathname.startsWith("/docs/") || pathname === "/riga_road_signs.jpg") && req.method === "GET") {
      const subPath = pathname.replace(/^\//, "");
      const docCandidates = [
        path.resolve(__dirname, "../../", subPath),
        path.resolve(__dirname, "../", subPath),
        path.resolve(__dirname, "../public", subPath),
        path.resolve(process.cwd(), subPath),
        path.resolve(process.cwd(), "public", subPath)
      ];
      for (const docFilePath of docCandidates) {
        if (fs.existsSync(docFilePath) && fs.statSync(docFilePath).isFile()) {
          const ext = path.extname(docFilePath).toLowerCase();
          const mimeTypes = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".svg": "image/svg+xml"
          };
          res.writeHead(200, { "Content-Type": mimeTypes[ext] || "application/octet-stream" });
          fs.createReadStream(docFilePath).pipe(res);
          return;
        }
      }
    }

    // Health Check
    if (
      pathname === "/health" ||
      pathname === "/api/health" ||
      pathname === "/api/v1/health" ||
      pathname === "/api/index.js" ||
      pathname === "/api" ||
      pathname === "/api/"
    ) {
      return sendJson(200, {
        status: "ok",
        service: "Blind AI Backend",
        aiProvider: aiService.activeProviderName,
        geminiConfigured: !!env.geminiApiKey,
        supabaseConfigured: !!env.supabaseKey,
        timestamp: new Date().toISOString()
      });
    }

    // 1. Environment / Scene Description
    if (pathname === "/api/v1/environment/describe" && req.method === "POST") {
      req.body = await readBody();
      return environmentController.describeEnvironment(req, {
        json: data => sendJson(200, data),
        status: code => ({ json: data => sendJson(code, data) })
      });
    }

    // 2. Where Am I? Location Context
    if (pathname === "/api/v1/environment/where-am-i" && req.method === "POST") {
      req.body = await readBody();
      return environmentController.whereAmI(req, {
        json: data => sendJson(200, data),
        status: code => ({ json: data => sendJson(code, data) })
      });
    }

    // 2b. Signboard & Street Sign Detection (Gemini Vision)
    if (pathname === "/api/v1/environment/detect-signs" && req.method === "POST") {
      req.body = await readBody();
      return environmentController.detectSignboards(req, {
        json: data => sendJson(200, data),
        status: code => ({ json: data => sendJson(code, data) })
      });
    }

    // 2c. Complete Riga (Latvia) Road Signs + Tree Catalog
    if (pathname === "/api/v1/environment/road-signs" && req.method === "GET") {
      req.query = Object.fromEntries(parsedUrl.searchParams.entries());
      return environmentController.getRoadSignsCatalog(req, {
        json: data => sendJson(200, data),
        status: code => ({ json: data => sendJson(code, data) })
      });
    }

    // 3. Voice Intent Parsing
    if (pathname === "/api/v1/voice/intent" && req.method === "POST") {
      req.body = await readBody();
      return voiceController.parseVoiceIntent(req, {
        json: data => sendJson(200, data),
        status: code => ({ json: data => sendJson(code, data) })
      });
    }

    // 4. Routes List & Route Planning
    if (pathname === "/api/v1/routes" && req.method === "GET") {
      return routesController.getRoutes(req, {
        json: data => sendJson(200, data)
      });
    }

    if (pathname === "/api/v1/routes/plan" && req.method === "POST") {
      req.body = await readBody();
      return routesController.planRoute(req, {
        json: data => sendJson(200, data)
      });
    }

    // 5. Navigation Session Events (Obstacle logging & tracking)
    if (pathname.startsWith("/api/v1/navigation/sessions/") && pathname.endsWith("/events") && req.method === "POST") {
      const eventData = await readBody();
      console.log("[Backend] Recorded obstacle/navigation event:", eventData);
      
      // Persist to Supabase if configured
      try {
        await supabaseClient.recordObstacleEvent(eventData);
      } catch (dbErr) {
        console.warn("[Backend] Supabase log warning:", dbErr.message);
      }

      return sendJson(201, {
        status: "success",
        message: "Obstacle event recorded",
        eventId: "obs-" + Date.now(),
        data: eventData
      });
    }

    // 6. Unified AI Model Status & Trained Knowledge Summary
    if (pathname === "/api/v1/model/status" && req.method === "GET") {
      return sendJson(200, {
        status: "success",
        data: blindAiUnifiedModel.getModelSummary()
      });
    }

    // 7. Unified 11-Stage Pipeline Inference (Camera + ByteTrack + LiDAR + 3D + Velocity + Radar + Gemini + GPS/Tram)
    if (pathname === "/api/v1/model/infer" && req.method === "POST") {
      const body = await readBody();
      const result = await blindAiUnifiedModel.runUnifiedPipeline(body);
      return sendJson(200, {
        status: "success",
        data: result
      });
    }

    // 8. Continuous Visual Model Training (Ingest & learn from any image/scene provided by user)
    if (pathname === "/api/v1/model/train" && req.method === "POST") {
      const body = await readBody();
      const result = await blindAiUnifiedModel.trainOnImage(body);
      return sendJson(200, {
        status: "success",
        data: result
      });
    }

    // 9. Roboflow 23-Class Street Obstacle & Expanded Labeling Detection
    if (pathname === "/api/v1/model/roboflow-detect" && req.method === "POST") {
      const body = await readBody();
      const result = await blindAiUnifiedModel.detectWithRoboflow(body);
      return sendJson(200, {
        status: "success",
        data: result
      });
    }

    // 404 Fallback
    return sendJson(404, {
      status: "error",
      message: `Endpoint ${req.method} ${pathname} not found.`
    });

  } catch (err) {
    console.error("[Server Error]", err);
    return sendJson(500, {
      status: "error",
      message: err.message || "Internal server error"
    });
  }
};

const server = http.createServer(requestHandler);

if (require.main === module) {
  const startServer = (port) => {
    const onError = (err) => {
      if (err.code === "EADDRINUSE") {
        console.warn(`⚠️  Port ${port} is occupied by another process. Automatically switching to port ${port + 1}...`);
        server.removeListener("error", onError);
        startServer(port + 1);
      } else {
        console.error("[Server Listen Error]", err);
      }
    };

    server.once("error", onError);
    server.listen(port, () => {
      server.removeListener("error", onError);
      console.log(`\n=================================================`);
      console.log(`🚀 Blind AI Backend listening on port ${port}`);
      console.log(`🤖 Active AI Provider: ${aiService.activeProviderName}`);
      console.log(`🔑 Gemini API Key configured: ${env.geminiApiKey ? "YES (from GEMINI_API_KEY environment variable)" : "NO"}`);
      console.log(`🗄️  Supabase Key configured: ${env.supabaseKey ? "YES (from SUPABASE_KEY environment variable)" : "NO"}`);
      console.log(`📱 App URL:  http://localhost:${port}`);
      console.log(`📱 Base URL: http://localhost:${port}/api/v1`);
      console.log(`=================================================\n`);
    });
  };

  startServer(env.port);
}

requestHandler.server = server;
module.exports = requestHandler;
