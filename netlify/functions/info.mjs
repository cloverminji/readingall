export default async () => {
  return Response.json(
    { port: null, lanUrls: [] },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
};

export const config = {
  path: '/api/info'
};
