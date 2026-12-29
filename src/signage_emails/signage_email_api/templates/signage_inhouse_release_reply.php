<?php
/* 2026-12-28 Inhouse Allowance - balance release reply (mailtype "allowance_reply").
   A plain reply in the CMD approval mail thread: the text Recce Operations typed, as it is (no banner, boxes or table).
   data = { message: "plain text with line breaks" } */
$msg=(string)($data['message']??'');
echo '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#111827">'.nl2br(htmlspecialchars($msg,ENT_QUOTES,'UTF-8')).'</div>';
