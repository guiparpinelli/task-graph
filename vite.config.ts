import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { tasksApiPlugin } from './server/tasksApiPlugin';

export default defineConfig({
  plugins: [react(), tasksApiPlugin()],
  server: {
    port: 5173,
    cors: false,
  },
});
