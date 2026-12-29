import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { environment: 'node', env: { MONGODB_URI: 'mongodb://127.0.0.1:1/never-the-real-database?serverSelectionTimeoutMS=500', ZOHO_API_ENABLED: 'false', SHOP_CONTACT_VERIFICATION: 'false', PROJECT_LIFECYCLE: 'false', MAX_FILE_SIZE: '52428800', MAX_IMAGE_SIZE: '3145728', MAX_VIDEO_SIZE: '10485760', FCM_PROJECT_ID: '', FCM_CLIENT_EMAIL: '', FCM_PRIVATE_KEY: '', GOOGLE_MAPS_API_KEY: '', TRACKING_ROAD_ROUTE: 'OFF', GOOGLE_ROADS_MATCH: 'OFF', GOOGLE_ROADS_API_KEY: '', GOOGLE_ROUTES_ESTIMATE: 'OFF', GOOGLE_ROUTES_API_KEY: '', TRACKING_CONFIG_VERSION: '1' }, testTimeout: 60000, hookTimeout: 120000, include: ['tests/**/*.test.ts'] },
});
