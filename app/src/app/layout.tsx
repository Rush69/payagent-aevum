import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PayAgent — AI payment assistant (Aevum Testnet)",
  description:
    "Type a payment instruction, get a structured quote, approve it yourself. Payee verified on-chain, daily cap enforced. Aevum Builder Challenge #1.",
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f7f9" },
    { media: "(prefers-color-scheme: dark)", color: "#0f1115" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
