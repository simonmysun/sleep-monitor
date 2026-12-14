import nodemailer from "nodemailer";
import { config } from "./config.ts";

export interface Mail {
  subject: string;
  text: string;
  html: string;
}

export async function sendMail(mail: Mail): Promise<{ delivered: boolean }> {
  const { host, port, secure, user, pass, from, to } = config.smtp;
  if (!host || !to || !from) {
    console.log(`[mail:stdout] ${mail.subject}\n${mail.text}`);
    return { delivered: false };
  }
  const transport = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user ? { user, pass } : undefined,
  });
  await transport.sendMail({
    from,
    to: to.split(",").map((address) => address.trim()),
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
  });
  return { delivered: true };
}
