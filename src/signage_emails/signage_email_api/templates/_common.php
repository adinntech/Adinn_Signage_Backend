<?php
/* Shared building blocks for the signage mails. Table-based, inline CSS (safe in Gmail / Outlook / Apple Mail).
   Design: full-width banner image, title + one-line subtitle, four summary tiles, rounded cards with a coloured title bar
   and fields laid out side by side (3 per line, bold label above a lighter value; no icons), file chips, a light info bar, logo sign-off.
   Fonts are light (400/500; only the title and card headings are 600). Banner and icons are PNGs on the web server
   (config asset_url -> templates/Images/ and icons/); no icons are used. */

function esc($v):string{return htmlspecialchars(is_scalar($v)?(string)$v:'',ENT_QUOTES|ENT_SUBSTITUTE,'UTF-8');}

const MAIL_FONT="'Montserrat','Segoe UI',Arial,Helvetica,sans-serif";
const MAIL_INK='#222222';
const MAIL_MUTED='#666666';
const MAIL_LINE='#e5e5e5';
const MAIL_ACCENT='#d71920';
const MAIL_NAVY='#111111';

/* Small PNG icon from templates/Images/icons/ (prefix 'chip-' for the summary tile icons). */
function ic(string $k,int $w=16,string $prefix=''):string{return '<img src="'.esc(rtrim($GLOBALS['signage_asset']??'','/').'/icons/'.$prefix.$k.'.png').'" width="'.$w.'" height="'.$w.'" alt="" style="display:block;border:0;width:'.$w.'px;height:'.$w.'px">';}

/* "2026-11-13T04:10:00Z" -> "13 Nov 2026"; anything that is not an ISO date is shown as sent. */
function mailDate($v):string{
 $s=trim((string)$v);
 if($s===''||!preg_match('/^\d{4}-\d{2}-\d{2}/',$s))return $s===''?date('d M Y'):$s;
 $t=strtotime($s);return $t?date('d M Y',$t):$s;
}

function fileSizeText(array $a):string{
 $raw=(string)($a['base64']??'');
 $at=strpos($raw,'base64,');if($at!==false)$raw=substr($raw,$at+7);
 $b=isset($a['size'])?(int)$a['size']:(int)(strlen($raw)*3/4);
 return $b>=1048576?round($b/1048576,1).' MB':max(1,(int)round($b/1024)).' KB';
}
function fileBadge(string $name):array{
 $e=strtolower(pathinfo($name,PATHINFO_EXTENSION));
 return match($e){'pdf'=>['PDF','#d71920'],'xls','xlsx'=>['XLS','#111111'],'doc','docx'=>['DOC','#111111'],'zip'=>['ZIP','#111111'],'png','jpg','jpeg','webp','gif'=>['IMG','#111111'],default=>['FILE','#111111']};
}

/* Opens the document: banner image, then the title and an optional one-line subtitle. ($icon is accepted for older calls; not shown.) */
function pageStart(string $title,string $subtitle,array $config,string $icon='',string $requestId=''):void{
 $f=MAIL_FONT;$GLOBALS['signage_asset']=$config['asset_url']??'';
 $banner=rtrim($config['asset_url']??'','/').'/Signage_Email_Header.png';
 echo '<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet"><title>'.esc($title).'</title></head>';
 echo '<body style="margin:0;padding:0;background:#f2f2f2;font-family:'.$f.';color:'.MAIL_INK.'">';
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2"><tr><td align="center" style="padding:20px 8px">';
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:700px;background:#ffffff;border:1px solid #dddddd;border-radius:10px;overflow:hidden">';
 /* Full-width banner image (the system-generated note is at the bottom). */
 echo '<tr><td align="left" style="padding:0;line-height:0;font-size:0;background:#ffffff"><img src="'.esc($banner).'" alt="Adinn Signage Solutions" width="700" style="display:block;width:100%;max-width:700px;height:auto;border:0"></td></tr>';
 echo '<tr><td height="5" style="height:5px;font-size:0;line-height:0;background-color:#d71920;background-image:linear-gradient(90deg,#111111,#d71920)">&nbsp;</td></tr>';
 echo '<tr><td style="padding:22px 24px 6px;font-family:'.$f.'"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr>';
 echo '<td valign="middle" style="border-left:3px solid '.MAIL_ACCENT.'"><div style="font-size:21px;line-height:1.3;font-weight:700;letter-spacing:-.2px;color:'.MAIL_NAVY.';padding-left:14px">'.esc($title).'</div>';
 if($subtitle!=='')echo '<div style="font-size:13px;font-weight:400;line-height:1.6;color:'.MAIL_MUTED.';padding:3px 0 0 14px">'.esc($subtitle).'</div>';
 echo '</td>';
 /* Optional Request ID at the top right of the title row (used instead of the four summary tiles). */
 if($requestId!=='')echo '<td align="right" valign="top" style="padding:2px 0 0 12px;font-family:'.$f.'"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_NAVY.'">Request ID</div><div style="font-size:12px;font-weight:400;color:'.MAIL_INK.';margin-top:2px;word-break:break-all">'.esc($requestId).'</div></td>';
 echo '</tr></table>';
}

/* Four summary tiles: Request ID, Date, Type, Requested by. */
function chips(array $data,string $typeLabel):void{
 $cells=[['id','Request ID',$data['requestId']??''],['date','Request Date',mailDate($data['requestDate']??'')],['type','Request Type',$typeLabel],['source','Requested By',$data['source']??'Operations Team']];
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 10px;width:calc(100% + 12px)"><tr>';
 foreach($cells as [,$label,$val]){
  echo '<td width="25%" valign="top" style="background:#f7f7f7;border:1px solid #e5e5e5;border-radius:8px;padding:10px"><div style="font-size:11px;font-weight:700;color:'.MAIL_NAVY.'">'.esc($label).'</div><div style="font-size:11.5px;font-weight:400;color:'.MAIL_INK.';margin-top:2px;word-break:break-word">'.esc($val).'</div></td>';
 }
 echo '</tr></table>';
}

/* "Dear Finance Team," with one opening sentence; skipped when the CRM sends its own message (bodyHtml). */
function financeGreeting(array $data,string $intro):void{if(empty($data['bodyHtml'])){para('Dear Finance Team,');para(esc($intro));}}
/* Closing line of the payment mails. */
function financeClosing(string $request):void{para(esc($request.' Please quote the Request ID in your confirmation reply.'));para('Thank you.');}

/* Paragraph of body text. */
function para(string $html):void{echo '<p style="font-size:13px;font-weight:400;line-height:1.7;color:'.MAIL_INK.';margin:0 0 12px">'.$html.'</p>';}

/* Icon for a row, picked from its label (when the caller gives no icon). */
function rowIcon(string $label):string{
 $l=strtolower($label);
 foreach([['mobile','phone'],['phone','phone'],['email','mail'],['gst','gst'],['pan','pan'],['aadhaar','key'],['bank','folder'],['address','pin'],['location','pin'],['area','pin'],['date','date'],['type','tag'],['contact','person'],['entered','person'],['code','key'],['order','folder'],['project','folder'],['scope','desc'],['description','desc'],['remarks','note']] as [$k,$i])if(strpos($l,$k)!==false)return $i;
 if(preg_match('/\bid\b/',$l))return 'key';
 if(preg_match('/client|vendor|firm|company/',$l))return 'building';
 return 'desc';
}
function rowCell(array $it,int $span,int $pct,bool $divider):string{
 return '<td colspan="'.$span.'" width="'.$pct.'%" valign="top" style="padding:10px;border-bottom:1px solid #ececec;'.($divider?'border-left:1px solid #ececec;':'').'"><div style="font-size:12px;font-weight:700;color:'.MAIL_NAVY.'">'.esc($it[1]).'</div><div style="font-size:11.5px;font-weight:400;color:'.MAIL_INK.';line-height:1.5;margin-top:2px;word-break:break-word">'.nl2br(esc($it[2])).'</div></td>';
}
/* [icon, label, value] rows laid out side by side, 3 per line, each with an icon. Long values (address, scope, notes)
   take a full line. An empty icon slot picks the icon from the label; empty values are skipped. */
function rowsHtml(array $rows,int $cols=3):string{
 $items=[];
 foreach($rows as $r){
  $label=(string)($r[1]??'');$val=$r[2]??'';
  if($val===null||trim((string)$val)==='')continue;
  $items[]=[(string)($r[0]??'')!==''?(string)$r[0]:rowIcon($label),$label,(string)$val];
 }
 $pct=(int)floor(100/$cols);$o='<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';$buf=[];
 $flush=function()use(&$buf,&$o,$cols,$pct){
  if(!$buf)return;
  $o.='<tr>';foreach($buf as $i=>$it)$o.=rowCell($it,1,$pct,$i>0);
  for($i=count($buf);$i<$cols;$i++)$o.='<td width="'.$pct.'%" style="border-bottom:1px solid #ececec;border-left:1px solid #ececec">&nbsp;</td>';
  $o.='</tr>';$buf=[];
 };
 foreach($items as $it){
  if(strlen($it[2])>34||strpos($it[2],"\n")!==false){$flush();$o.='<tr>'.rowCell($it,$cols,100,false).'</tr>';}
  else{$buf[]=$it;if(count($buf)===$cols)$flush();}
 }
 $flush();
 return $o.'</table>';
}

/* A rounded card with a coloured title bar. Colours default to a rotating blue / green / purple / orange; the accent
   follows the bar colour when not given. $num and $icon are accepted for older calls. */
function card(string $title,string $bodyHtml,string $headBg='',string $accent='',string $border='',?string $num=null,?string $icon=null):string{
 static $n=0;
 $themes=[['#f5f5f5','#d71920','#dddddd']];
 $by=[];
 if($headBg==='')[$headBg,$a,$b]=$themes[$n++%count($themes)];
 else[,$a,$b]=$themes[$by[$headBg]??0];
 $accent=$accent!==''?$accent:$a;$border=$border!==''?$border:$b;
 return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid '.$border.';border-radius:9px;overflow:hidden;margin:0 0 14px"><tr><td style="padding:11px 14px;background:'.$headBg.'"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td valign="middle" style="color:'.$accent.';font-size:13px;font-weight:700;letter-spacing:.2px">'.esc($title).'</td></tr></table></td></tr><tr><td style="padding:2px 6px 6px;background:#ffffff">'.$bodyHtml.'</td></tr></table>';
}

/* Attached files as small chips: coloured type badge, name, size (and the label the CRM gave it). */
function attachmentsCard(array $data,string $title,string $headBg='',string $accent='',string $hint=''):void{
 $items=is_array($data['attachments']??null)?$data['attachments']:[];
 if(!$items)return;
 $b='<div style="padding:8px 8px 2px">';
 if($hint!=='')$b.='<div style="font-size:11px;color:'.MAIL_MUTED.';margin:0 0 8px">'.esc($hint).'</div>';
 foreach($items as $a){
  $name=basename(str_replace('\\','/',(string)($a['filename']??'Document')));
  [$tag,$col]=fileBadge($name);
  $b.='<div style="display:inline-block;vertical-align:top;width:47%;min-width:200px;margin:0 1.5% 8px 0;border:1px solid #e5e5e5;border-radius:8px;padding:8px 10px;box-sizing:border-box"><span style="display:inline-block;background:'.$col.';color:#fff;font-size:9px;font-weight:600;border-radius:3px;padding:2px 5px;margin-right:6px">'.$tag.'</span><span style="font-size:11px;font-weight:500;color:'.MAIL_NAVY.';word-break:break-word">'.esc($name).'</span><div style="font-size:10px;color:'.MAIL_MUTED.';margin-top:3px">'.esc(fileSizeText($a)).(!empty($a['label'])?' &middot; '.esc($a['label']):'').'</div></div>';
 }
 echo card($title,$b.'</div>',$headBg!==''?$headBg:'#fdecee',$accent);
}

/* The reply instruction: light blue info bar. $title (optional) is a short semi-bold line above the text;
   $button is a small visual cue of the reply asked for (not a link). */
function actionBox(string $text,string $button='',string $title='Action Required'):void{
 $head=$title!==''?'<div style="font-size:13px;font-weight:700;color:#111111;margin:0 0 2px">'.esc($title).'</div>':'';
 $btn=$button!==''?'<td align="right" valign="middle" style="padding:0 14px 0 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:'.MAIL_NAVY.';color:#ffffff;font-size:12px;font-weight:500;border-radius:6px;padding:9px 14px;white-space:nowrap">'.esc($button).'</td></tr></table></td>':'';
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;background:#f7f7f7;border:1px solid #dddddd;border-left:3px solid #d71920;border-radius:6px"><tr><td valign="middle" style="padding:11px 14px;font-size:12px;font-weight:400;line-height:1.6;color:#111111">'.$head.esc($text).'</td>'.$btn.'</tr></table>';
}
function noteBar(string $text):void{actionBox($text,'','Please note');}

/* Two reply choices for the approval mail. */
function replyChoices(string $text='Please reply to this email with exactly one of the following:'):void{
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px;background:#f7f7f7;border:1px solid #dddddd;border-radius:9px"><tr><td style="padding:14px 16px"><div style="font-size:12.5px;font-weight:500;color:'.MAIL_NAVY.';margin:0 0 10px">'.esc($text).'</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
  .'<td width="49%" align="center" style="background:#ffffff;border:1px solid #111111;border-radius:8px;padding:11px;font-size:14px;font-weight:600;color:#111111">APPROVED</td><td width="2%">&nbsp;</td>'
  .'<td width="49%" align="center" style="background:#d71920;border:1px solid #d71920;border-radius:8px;padding:11px;font-size:14px;font-weight:600;color:#ffffff">NOT APPROVED</td>'
  .'</tr></table></td></tr></table>';
}

function messageBlock(array $data):void{
 /* bodyHtml is cleaned by index_signage.php (simple formatting tags only); the plain message is the fallback. */
 if(!empty($data['bodyHtml']))echo card('Additional Notes','<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';padding:8px 8px 4px">'.$data['bodyHtml'].'</div>');
 elseif(!empty($data['message']))echo card('Additional Notes','<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';padding:8px 8px 4px">'.nl2br(esc($data['message'])).'</div>');
}

/* Data-only details sent by the CRM: details.sections = [{title, rows:[{label,value}], table:{columns:[..], rows:[[..]]}}]. One card each. */
function detailsCards(array $data):void{
 $d=is_array($data['details']??null)?$data['details']:[];
 $sections=is_array($d['sections']??null)?$d['sections']:[];
 foreach($sections as $s){
  if(!is_array($s))continue;
  $title=trim((string)($s['title']??''));$rows=is_array($s['rows']??null)?$s['rows']:[];$t=is_array($s['table']??null)?$s['table']:null;
  $body='';
  if($rows){$list=[];foreach($rows as $r){if(is_array($r))$list[]=['',(string)($r['label']??''),(string)($r['value']??'')];}$body.=rowsHtml($list);}
  if($t&&is_array($t['columns']??null)&&is_array($t['rows']??null)){
   $body.='<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>';
   foreach($t['columns'] as $c)$body.='<td style="padding:8px 10px;background:#f5f5f5;border-bottom:1px solid #dddddd;font-size:10.5px;font-weight:700;color:#444444;text-transform:uppercase;letter-spacing:.3px">'.esc($c).'</td>';
   $body.='</tr>';
   foreach($t['rows'] as $r){if(!is_array($r))continue;$body.='<tr>';foreach($r as $cell)$body.='<td valign="top" style="padding:8px 10px;border-bottom:1px solid #ececec;font-size:11.5px;font-weight:400;color:'.MAIL_INK.';word-break:break-word">'.esc($cell).'</td>';$body.='</tr>';}
   $body.='</table>';
  }
  if($body===''||$title==='')continue;
  echo card($title,$body);
 }
}

/* Optional note written on the CRM mail screen (cleaned to simple tags by index_signage.php); only sent when the person changed the default text. */
function noteBlock(array $data,string $title):void{
 if(empty($data['bodyHtml']))return;
 echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px;padding:10px 14px;background:#f7f7f7;border-left:3px solid #d71920;border-radius:4px"><div style="font-size:11px;color:'.MAIL_MUTED.';margin-bottom:4px">'.esc($title).'</div>'.$data['bodyHtml'].'</div>';
}

/* Sign-off, logo and tagline; closes the document. */
function pageEnd(string $greeting,string $team,array $config,bool $company=true):void{
 echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px;border-top:1px solid #dddddd"><tr><td valign="bottom" style="font-size:12px;font-weight:400;line-height:1.7;color:#444444;padding:14px 0 14px">'.esc($greeting).'<br><strong style="font-weight:600;color:'.MAIL_NAVY.'">'.esc($team).'</strong>'.($company?'<br>Adinn Advertising Services Ltd.':'').'</td>';
 echo '<td align="right" valign="bottom" style="padding:6px 0 14px"><img src="'.esc($config['logo_url']).'" alt="Adinn" height="38" style="height:38px;width:auto;border:0;display:inline-block"><div style="font-size:12px;color:'.MAIL_ACCENT.';font-style:italic;font-weight:500;margin-top:4px">Ideas into Visible Impact</div></td></tr></table>';
 echo '</td></tr>';
 echo '<tr><td style="padding:10px 24px;background:#f7f7f7;border-top:1px solid #dddddd;font-family:'.MAIL_FONT.';font-size:11px;color:'.MAIL_MUTED.';text-align:center"><strong style="color:#111111">SYSTEM GENERATED EMAIL</strong> &nbsp;|&nbsp; ADINN CRM &nbsp;|&nbsp; Operations Workflow</td></tr>';
 echo '<tr><td style="padding:0;line-height:0;font-size:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="70%" height="6" style="background:'.MAIL_NAVY.';height:6px;font-size:0;line-height:0">&nbsp;</td><td width="30%" height="6" style="background:'.MAIL_ACCENT.';height:6px;font-size:0;line-height:0">&nbsp;</td></tr></table></td></tr>';
 echo '</table></td></tr></table></body></html>';
}
