import type { Metadata, Viewport } from "next";
import "./globals.css";
import { ToastProvider } from "../components/toast-provider";
import { SessionProvider } from "../components/session-provider";
import { MotionRoot } from "../components/motion-kit";

export const metadata: Metadata = {
  title: "تذكار | إدارة وتشغيل المصنع",
  description: "نظام تذكار لإدارة وتشغيل المصنع والمخازن والإنتاج والحسابات",
  icons: { icon: "/tezkar-logo.png", apple: "/icon-192.png" },
};

export const viewport: Viewport = {
  themeColor: "#0b1e4b"
};

export default function RootLayout({
  children
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ar" dir="rtl" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{__html:"try{if(localStorage.getItem('tezkar_theme')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}"}} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Aref+Ruqaa:wght@400;700&display=swap"
        />
      </head>
      <body><MotionRoot><ToastProvider><SessionProvider>{children}</SessionProvider></ToastProvider></MotionRoot></body>
    </html>
  );
}
