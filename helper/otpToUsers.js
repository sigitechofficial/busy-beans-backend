const dotenv = require("dotenv");
dotenv.config({ path: "../.env" });

const { attachments } = require("./attactments");
const attachment = attachments();
const { transporter } = require("./transpoter");
let Footer = require("./footer");
const { header } = require("./header");
const { emailDateFormate } = require("../utils/emailDateFormate");

/**
 * purpose "login": the sign-in code (2FA or unlock). Its own subject and wording, so it is not mistaken
 * for a welcome email, and the account's email in the body (copies may go to other inboxes via cc).
 */
module.exports = async function ({ email, name = "", otp = "", cc = [], purpose = "" }) {
  let footer = await Footer();
  let hiCustomer = `Hi ${name}!`;
  const isLogin = purpose === "login";
  const subject = isLogin
    ? `Your Busy Beans sign-in code: ${otp}`
    : `${hiCustomer}! Welcome to Busy Bean. We are thrilled to have you on board.`;
  const title = isLogin ? "Sign-in Code" : "OTP Verification Email";
  const intro = isLogin
    ? `Use this code to finish signing in to Busy Beans (account: ${String(email).replace(/[<>&"]/g, "")}):`
    : "Your One-Time Password (OTP) for verification is:";
  const outro = isLogin
    ? "This code is valid for 15 minutes. Do not share it with anyone. If you did not try to sign in, change your password."
    : "This code is valid for 15 minutes. Do not share it with anyone.";
  transporter.sendMail(
    {
      from: process.env.EMAIL_USERNAME, // sender address
      to: [`${email}`], //`${email}` list of receivers
      ...(cc.length ? { cc } : {}),
      subject,
      attachments: attachment.footer,
      replyTo: "noreply@busybeancoffee.com",
      html: `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Chivo:ital,wght@0,100..900;1,100..900&display=swap"
      rel="stylesheet"
    />
    <title>Welcome to Busy Bean</title>
  </head>
  <body
    style="
      margin: 0;
      padding: 10px 0px;
      font-family: Arial, sans-serif;
      background-color: #f8f8f8;
    "
  >
    <table
      align="center"
      border="0"
      cellpadding="0"
      cellspacing="0"
      width="100%"
      style="border-collapse: collapse; max-width: 600px"
    >
      <tr>
        <td align="center" style="padding: 5px 0">
         ${header}
        </td>
      </tr>
      <tr>
        <td
          align="center"
          style="
            padding: 20px;
            font-family: 'Chivo', sans-serif;
            color: #000000;
            font-size: 24px;
            font-weight: bold;
            line-height: 1.5;
          "
        >
          ${title}
        </td>
      </tr>
      <tr>
        <td
          style="
            padding-left: 37px;
            padding-right: 37px;
            font-family: 'Chivo', sans-serif;
            color: #000000;
            font-size: 24px;
            font-weight: bold;
            line-height: 1.5;
          "
        >
          ${hiCustomer}
        </td>
      </tr>
      <tr>
        <td
          style="
            padding-left: 37px;
            padding-right: 37px;
            padding-top: 20px;
            font-family: 'Chivo', sans-serif;
            color: rgba(0, 0, 0, 0.8);
            font-size: 16px;
            line-height: 1.5;
          "
        >
          ${intro}
        </td>
      </tr>
      <tr>
        <td
          style="
            padding-top: 10px;
            padding-left: 37px;
            font-family: 'Chivo', sans-serif;
            color: #86644c;
            font-size: 60px;
            font-weight: bold;
            letter-spacing: 25px;
            text-align: center;
          "
        >
          ${otp}
        </td>
      </tr>
      <tr>
        <td
          style="
            padding-left: 37px;
            padding-right: 37px;
            padding-top: 10px;
            font-family: 'Chivo', sans-serif;
            color: rgba(0, 0, 0, 0.8);
            font-size: 16px;
            line-height: 1.5;
          "
        >
          ${outro}
        </td>
      </tr>
      <tr>
        <td
          style="
            padding-left: 37px;
            padding-right: 37px;
            padding-top: 20px;
            font-family: 'Chivo', sans-serif;
            color: rgba(0, 0, 0, 0.8);
            font-size: 16px;
            line-height: 1.5;
            text-align: start;
          "
        >
          Need help? Contact us at
          <a
            href="mailto:info@busybeancoffee.com"
            style="color: #86644c; text-decoration: underline"
            >info@busybeancoffee.com</a
          >.
        </td>
      </tr>
       ${footer}
      `,
    },
    function (error, info) {
      if (error) {
        console.log(error);
      } else {
        console.log(info);
      }
    },
  );
};
