import { useLogto } from '@logto/react';
import { useState, useEffect } from 'react';
export function useAuth() {
  const { isAuthenticated, getIdTokenClaims, signIn, signOut } = useLogto();
  const [claims, setClaims] = useState(null);
  const [loading, setLoading] = useState(true);

  /** 获得用户声明,方便后续操作使用 */
  useEffect(() => {
    const loadClaims = async () => {
      if (isAuthenticated) {
        const data = await getIdTokenClaims();
        setClaims(data);
      } else {
        setClaims(null);
      }
      setLoading(false);
    };
    loadClaims();
  }, [isAuthenticated, getIdTokenClaims]);

  return {
    loginState: isAuthenticated,
    accountId: claims?.sub,
    user: claims,
    isLoading: loading,
    // 这里是登录和登出方法，传入回调地址，注意和你在 Logto 控制台配置的回调地址一致
    doLogin: () => signIn('http://localhost:3000/callback'),
    doLogout: () => signOut('http://localhost:3000/MainPage'),
  };
}
