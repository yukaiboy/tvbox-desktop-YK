import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

/**
 * 編輯器 / 工具鏈常用「寫臨時檔案再改名」的原子寫，臨時目錄會落在原始碼目錄裡，
 * Windows 上檔案檢視控制代碼未釋放時 chokidar 去 watch 它就會拋 EBUSY 把整個 dev server 打掛。
 * 這裡統一忽略臨時產物。
 */
const WATCH_IGNORED = ['**/.*.tmpdir/**', '**/*.tmp', '**/*.tmpdir/**', '**/.~*']

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          fpsWorker: resolve(__dirname, 'src/main/services/fpsWorker.ts'),
          ocrWorker: resolve(__dirname, 'src/main/services/ocrWorker.ts')
        }
      }
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [react()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') }
      }
    },
    server: { watch: { ignored: WATCH_IGNORED } }
  }
})
