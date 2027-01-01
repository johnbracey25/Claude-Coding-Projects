/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async headers() {
    const revision = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12);
    return revision ? [{
      source: "/login",
      headers: [{ key: "X-Eve-Release", value: revision }],
    }] : [];
  },
};

export default nextConfig;
