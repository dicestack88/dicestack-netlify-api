const { applyCors, issueToken, checkPassword } = require("../lib/security");

async function readJson(req, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

module.exports = async function handler(req, res) {
  if (!applyCors(req, res)) return res.status(403).json({ error: "Origin not allowed" });
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const body = await readJson(req);
    if (!checkPassword(body.password)) {
      return res.status(401).json({ error: "Incorrect password" });
    }
    return res.status(200).json({
      token: issueToken(),
      expiresIn: 6 * 60 * 60
    });
  } catch (error) {
    const status = error.message === "Request too large" ? 413 : 400;
    return res.status(status).json({ error: status === 413 ? "Request too large" : "Invalid request" });
  }
};
