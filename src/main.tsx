import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import '@vp-tw/cjk-web-fonts-fusion-pixel-font/dist/12px/proportional/zh_hans/Fusion-Pixel-12px-Proportional-Simplified-Chinese.css';
import './styles/tokens.css';
import './styles/global.css';
import './styles/pixel.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
