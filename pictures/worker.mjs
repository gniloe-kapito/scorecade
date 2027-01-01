import { DurableObject } from "cloudflare:workers";

const root = "https://scorecade-pictures.danvox123hyu.workers.dev/p/";
const cors = {
  "Access-Control-Allow-Origin": "https://gniloe-kapito.github.io",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};
const error = (status, error) => Response.json({error}, {status, headers: cors});
const MiB = 1024 * 1024;

function valid(bytes, type) {
  const b = new Uint8Array(bytes);
  const at = (i, s) => [...s].every((c,j) => b[i+j] === c.charCodeAt(0));
  switch (type) {
    case "image/png": return b.length >= 45 && at(0,"\x89PNG\r\n\x1a\n") && at(12,"IHDR") && at(b.length-8,"IEND");
    case "image/jpeg": return b.length >= 16 && at(0,"\xff\xd8\xff") && at(b.length-2,"\xff\xd9");
    case "image/webp": return b.length >= 24 && at(0,"RIFF") && at(8,"WEBPVP8") && new DataView(bytes).getUint32(4,true) === b.length-8;
    case "image/gif": return b.length >= 20 && (at(0,"GIF87a") || at(0,"GIF89a")) && b.at(-1) === 59;
    default: return false;
  }
}

// Private RPC only. Never expire or evict an active picture.
export class PicturePool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS parts(id TEXT, owner INTEGER, mime TEXT, n INTEGER, data BLOB, PRIMARY KEY(id,n)) WITHOUT ROWID");
  }
  put(id, owner, mime, bytes) {
    try {
      this.ctx.storage.transactionSync(() => {
        for (let i=0; i<bytes.byteLength; i+=MiB) {
          this.sql.exec("INSERT INTO parts VALUES(?,?,?,?,?)",id,owner,mime,i,bytes.slice(i,i+MiB));
        }
        if (this.sql.databaseSize > 800_000_000) throw Error("full");
      });
      return true;
    } catch (e) {
      if (e.message === "full" || /SQLITE_FULL/.test(e.message)) return false;
      throw e;
    }
  }
  remove(id, owner) {
    this.sql.exec("DELETE FROM parts WHERE id=? AND owner=?",id,owner);
  }
  read(id) {
    const rows = this.sql.exec("SELECT mime,data FROM parts WHERE id=? ORDER BY n",id).toArray();
    if (!rows.length) return new Response(null,{status:404});
    return new Response(new Blob(rows.map(r => r.data)), {headers:{
      "Content-Type":rows[0].mime, "X-Content-Type-Options":"nosniff",
      "Content-Security-Policy":"default-src 'none'; sandbox",
      "Access-Control-Allow-Origin":"*", "Cache-Control":"public, max-age=300"
    }});
  }
}

async function handle(req, env) {
  const url = new URL(req.url);
  const pool = env.POOL.getByName("profile-images");
  if (req.method === "GET" && /^\/p\/[a-f0-9-]{36}$/.test(url.pathname)) {
    return pool.read(url.pathname.slice(3));
  }
  if (url.pathname !== "/api/me/picture") return error(404,"Не найдено");
  if (req.method === "OPTIONS") return new Response(null,{status:204,headers:cors});
  if (!["POST","DELETE"].includes(req.method)) return error(405,"Метод не поддерживается");
  const authorization = req.headers.get("Authorization");
  if (!authorization) return error(401,"Войдите в аккаунт");
  const me = await env.API.fetch("https://scorecade-api.danvox123hyu.workers.dev/api/me",{headers:{authorization}});
  if (!me.ok) return error(me.status,"Не удалось проверить вход");
  const {user} = await me.json();
  if (!Number.isInteger(user?.id)) return error(401,"Войдите в аккаунт");
  const upload = req.method === "POST";
  let kind = url.searchParams.get("type"), file;
  if (upload) {
    if (!(await env.UPLOADS.limit({key:String(user.id)})).success) return error(429,"Повторите через минуту");
    if (Number(req.headers.get("Content-Length") ?? Infinity) > 9*MiB) return error(413,"Слишком большой запрос");
    const form = await req.formData().catch(() => null);
    kind = form?.get("type");
    file = form?.get("file");
  }
  if (kind !== "avatar" && kind !== "banner") return error(400,"Укажите аватарку или баннер");
  const prev = user[kind+"Url"] ?? null;
  let next = null;
  if (upload) {
    if (!(file instanceof File) || !file.size) return error(400,"Выберите файл");
    if (file.size > (kind === "avatar" ? 4 : 8)*MiB) return error(413,"Файл слишком большой");
    const bytes = await file.arrayBuffer();
    if (!valid(bytes,file.type)) return error(415,"Проверьте формат изображения");
    const id = crypto.randomUUID();
    if (!await pool.put(id,user.id,file.type,bytes)) return error(507,"Хранилище заполнено");
    next = root + id;
  }
  // Compare and swap. Leave the old image intact if the profile changed concurrently.
  const row = await env.DB.prepare("UPDATE users SET "+kind+"_url=?, "+kind+"_key=NULL WHERE id=? AND banned=0 AND "+kind+"_url IS ? RETURNING avatar_url AS avatarUrl,banner_url AS bannerUrl")
    .bind(next,user.id,prev).first();
  if (!row) {
    if (next) await pool.remove(next.slice(root.length),user.id);
    return error(409,"Профиль изменился. Обновите страницу");
  }
  if (prev?.startsWith(root)) await pool.remove(prev.slice(root.length),user.id).catch(() => console.warn("Previous picture retained"));
  return Response.json({user:{...user,...row}},{headers:cors});
}

export default {
  async fetch(req,env) {
    try { return await handle(req,env); }
    catch (e) {
      console.error(e.name);
      return error(503,"Хранилище временно недоступно");
    }
  }
};
