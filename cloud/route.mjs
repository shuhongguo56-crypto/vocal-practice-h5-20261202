// build.mjs supplies the API modules and HTML assets for the standalone Worker.
const browserHeaders = {
  'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff',
  'X-Robots-Tag':'noindex, nofollow, noarchive',
  'Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Permissions-Policy':'microphone=(self), camera=(), geolocation=()'
};
let lastShareCleanup = 0;

function browserResponse(request, body, type, status = 200, extraHeaders = {}) {
  return new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: {...browserHeaders,'Content-Type':`${type}; charset=utf-8`,...extraHeaders}
  });
}

function embeddedPageResponse(request,page) {
  const csp = browserHeaders['Content-Security-Policy']
    .replace("script-src 'self'",`script-src 'self' '${page.scriptHash}'`)
    .replace("style-src 'self'",`style-src 'self' '${page.styleHash}'`);
  return browserResponse(request,page.html,'text/html',200,{'Content-Security-Policy':csp});
}

export default {
  async fetch(request,env,context) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/practice/')) {
      const response = await practiceApi.fetch(request,{...env,PRACTICE_CATALOG:privateCatalog,PRACTICE_MOBILE_TRACKS:privateMobileTracks},context);
      if (response.ok && request.method === 'GET' && path === '/api/practice/recordings' && context?.waitUntil && Date.now() - lastShareCleanup > 900_000) {
        lastShareCleanup = Date.now();
        context.waitUntil(cleanupExpired(env.BUCKET,lastShareCleanup,1).catch(() => {}));
      }
      return response;
    }
    if (path.startsWith('/api/')) return api.fetch(request,env,context);
    if (!['GET','HEAD'].includes(request.method)) return browserResponse(request,'不支持这个操作。','text/plain',405);
    if (/^\/teacher\/[a-f0-9]{64}\/?$/.test(path)) return embeddedPageResponse(request,embeddedPages.teacherPage);
    if (path === '/teacher.js') return browserResponse(request,teacherAssets.script,'text/javascript');
    if (path === '/teacher.css') return browserResponse(request,teacherAssets.styles,'text/css');
    if (path === '/') {
      return browserResponse(request,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>练声作业</title><link href="/teacher.css" rel="stylesheet"><main class="teacher-shell"><h1>练声作业</h1><p>打开你收到的作业链接，就能在一页收听本次提交的录音。练习请使用你的个人链接。</p></main></html>','text/html');
    }
    if (path === '/practice' || path === '/practice/') {
      return embeddedPageResponse(request,embeddedPages.practicePage);
    }
    const asset = path.slice(1);
    if (Object.hasOwn(ownerAssets,asset) && asset !== 'index.html') {
      const type = asset.endsWith('.css') ? 'text/css' : 'text/javascript';
      return browserResponse(request,ownerAssets[asset],type);
    }
    if (path === '/robots.txt') return browserResponse(request,'User-agent: *\nDisallow: /\n','text/plain');
    if (path === '/favicon.ico') return new Response(null,{status:204,headers:browserHeaders});
    return browserResponse(request,'请打开你收到的完整练习链接或作业链接。','text/plain',404);
  },
  async scheduled(controller,env,context) {
    await Promise.all([api.scheduled(controller,env,context),practiceApi.cleanup(env.BUCKET,controller.scheduledTime || Date.now())]);
  }
};
