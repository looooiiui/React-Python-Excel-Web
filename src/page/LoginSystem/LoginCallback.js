// LoginCallback.js

import { useHandleSignInCallback } from '@logto/react';
import { useNavigate } from 'react-router-dom';

/**
 * 给 Logto 提供的 signIn callback 页面
 * 这个页面会在用户登录成功后被 Logto 重定向到
 * 你可以在这里处理登录回调逻辑，比如获取用户信息、存储 token 等
 * 然后再重定向到你的应用的主页面或者其他页面 
 */
export default function Callback() {
  const navigate = useNavigate();

  // 专门用来处理登录回调的hook
  const { isLoading } = useHandleSignInCallback(() => {
      navigate('/MainPage');
  });

  if (isLoading) {
    return <div> 重定向到 Logto 登录组件 </div>;
  }
  return <div>跳转到账号中心</div>;
}