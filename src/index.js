import React, { StrictMode }     from 'react';
import ReactDOM                  from 'react-dom/client';
import './index.css';
import App                       from './App';
import reportWebVitals           from './reportWebVitals';
import { BrowserRouter }         from 'react-router-dom';
import { LogtoProvider, UserScope }         from '@logto/react';

/**
 * Login configuration for Logto
 * 注意：这里的endpoint和appId需要替换为你自己的Logto应用的配置
 * 应用配置从你的云 Logto 控制台复制获取
 */
const loginConfig = {
  endpoint: 'https://ad3lp3.logto.app/',
  appId: 's54sehd1vu9nw4cdfplka',
  scopes: [
    UserScope.OpenId,
    UserScope.Profile,
    UserScope.OfflineAccess,
    UserScope.Roles
  ]
};
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <LogtoProvider config={loginConfig}>
    <StrictMode>
      <BrowserRouter future={{
        v7_startTransition: true,
        v7_relativeSplatPath: true
      }}>
        <App />
      </BrowserRouter>
    </StrictMode>
  </LogtoProvider>
);

// If you want to start measuring performance in your app, pass a function
// to log results (for example: reportWebVitals(console.log))
// or send to an analytics endpoint. Learn more: https://bit.ly/CRA-vitals
reportWebVitals();
