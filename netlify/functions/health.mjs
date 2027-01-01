export default async () => {
  return Response.json(
    { ok: true, service: 'readingall-v1', runtime: 'netlify' },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
};

export const config = {
  path: '/api/health'
};
