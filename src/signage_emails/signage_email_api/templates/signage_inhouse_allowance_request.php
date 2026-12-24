<?php require_once __DIR__.'/_common.php';
/* Recce Allowance - Payment Approval (own template: no other mail uses it). One person or several.
   The CRM sends only data (allowance.*); the totals, the account details and each person's lines are laid out here.
   One person : allowance = {employee, project, rows, total, totalValue, account, requestedBy}
   Several    : allowance = {project, people:[{employee, rows, total, totalValue, account}], total, totalValue}
   Header     : title "Payment Approved" with the Request ID at the top right (no subtitle, tiles, status label or greeting).
   Optional   : allowance.release = {releaseNowValue, holdValue?, holdNote?} when CMD approved the full amount but only a part is released now;
                the rest stays on hold until the bills are verified (then mailtype "allowance_balance" asks for the balance).
   Or amounts : allowance.amounts = {approvedTotal, firstReleaseTotal, balanceLaterTotalValue} and people[i].amounts = {approvedTotal, firstRelease, balanceLater}.
   Overflow   : allowance.kind = "OVERFLOW" with employee, amounts, rows, approval, account (bills above the allocation are paid). */
$a=is_array($data['allowance']??null)?$data['allowance']:[];
$people=[];
foreach((is_array($a['people']??null)?$a['people']:[]) as $one){if(is_array($one))$people[]=$one;}
if(!$people)$people=[$a];
$p=is_array($a['project']??null)?$a['project']:(is_array($people[0]['project']??null)?$people[0]['project']:[]);

/* ₹ with Indian grouping and two decimals: 272370 -> ₹2,723.70 */
if(!function_exists('inr')){function inr($v):string{
 $n=round((float)$v,2);$neg=$n<0;$s=number_format(abs($n),2,'.','');
 [$i,$d]=explode('.',$s);$last=substr($i,-3);$rest=strlen($i)>3?substr($i,0,-3):'';
 if($rest!=='')$last=preg_replace('/\B(?=(\d{2})+(?!\d))/',',',$rest).','.$last;
 return ($neg?'-':'').'₹'.$last.'.'.$d;
}}
if(!function_exists('lineValue')){function lineValue(array $r):float{
 if(isset($r['amountValue'])&&is_numeric($r['amountValue']))return (float)$r['amountValue'];
 return (float)preg_replace('/[^\d.]/','',(string)($r['amount']??'0'));
}}
/* "₹1,050.55" or 1050.55 -> 1050.55 */
$money=function($v):float{return is_numeric($v)?(float)$v:(float)preg_replace('/[^\d.\-]/','',(string)$v);};

if(strtoupper((string)($a['kind']??''))==='OVERFLOW'){
 $cell=function(string $t,string $al='left',string $x=''):string{return '<td align="'.$al.'" valign="top" style="padding:9px 8px;border-bottom:1px solid #ececec;font-size:12.5px;color:'.MAIL_INK.';'.$x.'">'.esc($t).'</td>';};
 pageStart('Recce Allowance - Overflow Payment','',$config,'tag',(string)($data['requestId']??''));
 if(!empty($data['bodyHtml']))echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px">'.$data['bodyHtml'].'</div>';
 financeGreeting($data,'The approved bills have exceeded the amount issued. The overflow payment details are furnished below for your processing.');
 echo card('Project Details',rowsHtml([['','Client',$p['client']??''],['','Project Code',$p['code']??''],['','Order No.',$p['orderNo']??''],['','Recce Period',$p['period']??''],['','Total Shops',$p['shopCount']??''],['','Project',$p['name']??''],['','Project Allocation',$p['projectAllocation']??'']]));
 $pay=0.0;
 foreach($people as $one){
  $emp=is_array($one['employee']??null)?$one['employee']:[];$m=is_array($one['amounts']??null)?$one['amounts']:[];$acc=is_array($one['account']??null)?$one['account']:[];
  $name=(string)($emp['name']??'');$now=$money($m['payableNow']??$m['overflow']??$one['totalValue']??0);$pay+=$now;
  $t='<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';
  foreach(['allocation'=>'Allocation','firstRelease'=>'First release','balanceRelease'=>'Balance release','issued'=>'Total issued','approvedBills'=>'Approved bills','overflow'=>'Overflow (bills above the issued amount)','payableNow'=>'Payable now','totalPaid'=>'Total paid after this'] as $k=>$label){
   if(!isset($m[$k]))continue;
   if($k==='approvedBills'&&isset($m['approvedBillsCount']))$label.=' ('.$m['approvedBillsCount'].' bills)';
   $x=$k==='payableNow'?'font-weight:700;background:#f2f2f2':'';
   $t.='<tr>'.$cell($label,'left',$x).$cell(inr($money($m[$k])),'right',$x).'</tr>';
  }
  echo card($name.((($emp['employeeId']??'')!=='')?' ('.$emp['employeeId'].')':'').' - Amount Details',$t.'</table>');
  $lines=is_array($one['rows']??null)?$one['rows']:[];
  if($lines){
   $t='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$cell('Sr.No','left','font-weight:700').$cell('Date','left','font-weight:700').$cell('Description','left','font-weight:700').$cell('Amount','right','font-weight:700').'</tr>';
   foreach($lines as $r){if(is_array($r))$t.='<tr>'.$cell((string)($r['no']??'')).$cell((string)($r['from']??'')).$cell((string)($r['description']??'')).$cell(inr(lineValue($r)),'right','font-weight:600').'</tr>';}
   echo card('Overflow Bills',$t.'</table>');
  }
  echo card('Bank Details',rowsHtml([['','Bank',$acc['bank']??''],['','Account Holder',$acc['holder']??''],['','Account Number',$acc['number']??''],['','IFSC Code',$acc['ifsc']??''],['','Mobile Number',$acc['mobile']??'']]));
  $ap=is_array($one['approval']??null)?$one['approval']:[];
  if($ap)echo card('Approval',rowsHtml([['','Operations',$ap['operations']??''],['','Operation Head',$ap['operationHead']??''],['','CMD',$ap['cmd']??''],['','Released By',$ap['releasedBy']??''],['','Released At',$ap['releasedAt']??'']]));
 }
 attachmentsCard($data,'Attachments');
 financeClosing('Kindly arrange the overflow payment of '.inr($pay).'.');
 pageEnd('Regards,','Recce Operations Team',$config);
 return;
}

/* Per person: the overall amount. */
$calc=[];$grand=0.0;
foreach($people as $i=>$one){
 $sum=0.0;
 foreach((is_array($one['rows']??null)?$one['rows']:[]) as $r){if(is_array($r))$sum+=lineValue($r);}
 $total=isset($one['totalValue'])&&is_numeric($one['totalValue'])?(float)$one['totalValue']:$sum;
 $m=is_array($one['amounts']??null)?$one['amounts']:[];
 $approved=isset($m['approvedTotal'])?$money($m['approvedTotal']):$total;
 $now=isset($m['firstRelease'])?$money($m['firstRelease']):(isset($one['releaseNowValue'])&&is_numeric($one['releaseNowValue'])?min((float)$one['releaseNowValue'],$approved):null);
 /* rows = the lines of this mail; their total is shown under the table */
 $rowTotal=isset($one['total'])&&!isset($one['totalValue'])?$money($one['total']):$total;
 $calc[$i]=['total'=>$approved,'now'=>$now,'rows'=>$rowTotal];$grand+=$approved;
}
if(isset($a['totalValue'])&&is_numeric($a['totalValue'])&&count($people)>1)$grand=(float)$a['totalValue'];
$count=count($people);
/* Part release: approved in full, only releaseNowValue is paid now, the rest is on hold. */
$rel=is_array($a['release']??null)?$a['release']:[];
$relNow=isset($rel['releaseNowValue'])&&is_numeric($rel['releaseNowValue'])?min((float)$rel['releaseNowValue'],$grand):null;
$relHold=$relNow!==null?(isset($rel['holdValue'])&&is_numeric($rel['holdValue'])?(float)$rel['holdValue']:max(0.0,$grand-$relNow)):0.0;
$am=is_array($a['amounts']??null)?$a['amounts']:[];
if(isset($am['approvedTotal']))$grand=$money($am['approvedTotal']);
if(isset($am['firstReleaseTotal'])&&$money($am['firstReleaseTotal'])<$grand){
 $relNow=$money($am['firstReleaseTotal']);
 $relHold=isset($am['balanceLaterTotalValue'])?$money($am['balanceLaterTotalValue']):max(0.0,$grand-$relNow);
}
$names=array_map(function($one){$e=is_array($one['employee']??null)?$one['employee']:[];return (string)($e['name']??'');},$people);

/* Simple header: title with the Request ID at the top right; no subtitle, summary tiles or status label. */
pageStart('Recce Allowance - Payment Approved','',$config,'tag',(string)($data['requestId']??''));

/* The message written on the CRM mail screen (cleaned to simple tags by index_signage.php); the default wording is the fallback. */
if(!empty($data['bodyHtml'])){echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px">'.$data['bodyHtml'].'</div>';}

financeGreeting($data,'The recce allowance has been approved. The payment details are furnished below for your processing.');

/* 1. Project details */
echo card('Project Details',rowsHtml([
 ['','Client',$p['client']??''],
 ['','Project Code',$p['code']??''],
 ['','Order No.',$p['orderNo']??''],
 ['','Recce Period',$p['period']??''],
 ['','Total Shops',($p['shopCount']??'')!==''?$p['shopCount']:($p['shops']??'')],
 ['','Project',$p['name']??''],
]));

/* 2. Total payable */
$th=function(string $t,string $al='right'):string{return '<td align="'.$al.'" style="padding:9px 8px;font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.';background:#f5f5f5;border-bottom:1px solid #d1d5db">'.esc($t).'</td>';};
$td=function(string $t,string $al='right',string $x=''):string{return '<td align="'.$al.'" valign="top" style="padding:9px 8px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:'.MAIL_INK.';'.$x.'">'.esc($t).'</td>';};
echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#fdf2f2;border:1px solid #f3c9cc;border-radius:9px"><tr><td style="padding:16px 18px"><div style="font-size:12px;font-weight:700;color:'.MAIL_NAVY.'">'.($relNow!==null?'Total Amount Approved by CMD':'Total Amount Payable').'</div><div style="font-size:28px;font-weight:700;line-height:1.3;color:'.MAIL_ACCENT.'">'.esc(inr($grand)).'</div><div style="font-size:12px;color:'.MAIL_MUTED.'">'.esc($count.' employee'.($count===1?'':'s')).(($p['shopCount']??'')!==''?' &nbsp;|&nbsp; '.esc($p['shopCount']).' shops':'').'</div></td></tr></table>';
/* 2b. Part release: approved in full, released in parts */
if($relNow!==null){
 $t=function(string $l,string $v,string $bg,string $bd,string $col):string{return '<td width="33%" valign="top" style="background:'.$bg.';border:1px solid '.$bd.';border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.'">'.esc($l).'</div><div style="font-size:18px;font-weight:700;margin-top:3px;color:'.$col.'">'.esc($v).'</div></td>';};
 echo card('Release Plan','<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:4px -6px 0;width:calc(100% + 12px)"><tr>'.$t('Approved by CMD',inr($grand),'#f7f7f7','#e5e5e5',MAIL_NAVY).$t('Release Now',inr($relNow),'#e8f5ec','#bfe3c9','#166534').$t('On Hold',inr($relHold),'#fff7e6','#f5d9a3','#b45309').'</tr></table>');
}
/* 2c. Several persons: each one's own amount, then the overall total. people[i].releaseNowValue is used for a part release. */
if($count>1){
 $anyRel=false;foreach($calc as $c){if($c['now']!==null&&$c['now']<$c['total'])$anyRel=true;}
 $sumNow=0.0;
 $o='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Person','left').$th('Approved').($anyRel?$th('Release Now').$th('On Hold'):'').'</tr>';
 foreach($people as $i=>$one){
  $now=$calc[$i]['now']??$calc[$i]['total'];$sumNow+=$now;
  $o.='<tr>'.$td($names[$i],'left').$td(inr($calc[$i]['total'])).($anyRel?$td(inr($now)).$td(inr($calc[$i]['total']-$now)):'').'</tr>';
 }
 $o.='<tr>'.$td('Overall Total','left','font-weight:700').$td(inr($grand),'right','font-weight:700').($anyRel?$td(inr($sumNow),'right','font-weight:700').$td(inr($grand-$sumNow),'right','font-weight:700'):'').'</tr></table>';
 echo card('Person-wise Summary',$o);
}
/* 3. One card per person: who, what is payable, the account details and that person's own from / to lines */
foreach($people as $i=>$one){
 $emp=is_array($one['employee']??null)?$one['employee']:[];
 $acc=is_array($one['account']??null)?$one['account']:[];
 $rows=is_array($one['rows']??null)?$one['rows']:[];
 $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 4px"><tr>'
  .'<td valign="middle" style="padding:8px 8px 4px"><div style="font-size:15px;font-weight:700;color:'.MAIL_NAVY.'">'.esc($names[$i]).'</div>'.((($emp['employeeId']??'')!=='')?'<div style="font-size:11.5px;color:'.MAIL_MUTED.'">Employee ID: '.esc($emp['employeeId']).'</div>':'').'</td>'
  .'<td align="right" valign="middle" style="padding:8px 8px 4px"><span style="display:inline-block;background:#fdf2f2;border:1px solid #f3c9cc;border-radius:8px;padding:6px 12px"><span style="display:block;font-size:10.5px;color:'.MAIL_MUTED.'">Payable Amount</span><span style="font-size:16px;font-weight:700;color:'.MAIL_ACCENT.'">'.esc(inr($calc[$i]['now']??$calc[$i]['total'])).'</span></span></td></tr></table>';
 if($calc[$i]['now']!==null&&$calc[$i]['now']<$calc[$i]['total'])$b.=rowsHtml([['','Approved',inr($calc[$i]['total'])],['','Release Now',inr($calc[$i]['now'])],['','Balance Later',inr($calc[$i]['total']-$calc[$i]['now'])]]);
 if(trim((string)($acc['number']??''))==='')$b.='<div style="padding:8px 10px;margin:0 6px 8px;border-radius:6px;background:#fef2f2;color:#b91c1c;font-size:12.5px;font-weight:700">Account details not saved yet. Operations will share them.</div>';
 $b.=rowsHtml([
  ['','Bank',$acc['bank']??''],
  ['','Account Holder',$acc['holder']??''],
  ['','Account Number',$acc['number']??''],
  ['','IFSC Code',$acc['ifsc']??''],
  ['','Mobile Number',$acc['mobile']??''],
 ]);
 if($rows){
  $b.='<div style="padding:12px 8px 2px;font-size:12px;font-weight:700;color:'.MAIL_NAVY.'">Allowance Details</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No','left').$th('From','left').$th('To','left').$th('Description','left').$th('Days').$th('Per Day').$th('Amount').'</tr>';
  foreach($rows as $r){if(!is_array($r))continue;
   $b.='<tr>'.$td((string)($r['no']??''),'left').$td((string)($r['from']??''),'left').$td((string)($r['to']??''),'left').$td((string)($r['description']??''),'left').$td((string)($r['days']??'')).$td((string)($r['perDay']??'')).$td((string)($r['amount']??''),'right','font-weight:600').'</tr>';
  }
  $b.='<tr><td colspan="6" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;color:'.MAIL_INK.';background:#fdf2f2">Total '.esc($names[$i]).'</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.';background:#fdf2f2">'.esc(inr($calc[$i]['rows'])).'</td></tr></table>';
 }
 echo card(($count>1?($i+1).'. ':'').$names[$i].' - Bank & Allowance Details',$b);
}

/* 5. Grand total */
echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#f2f2f2;border:1px solid #dddddd;border-radius:9px"><tr><td style="padding:13px 16px"><div style="font-size:15px;font-weight:700;color:'.MAIL_NAVY.'">Grand Total</div><div style="font-size:12px;color:'.MAIL_MUTED.'">Payment for '.esc($count.' employee'.($count===1?'':'s')).'</div></td><td align="right" style="padding:13px 16px;font-size:22px;font-weight:700;color:'.MAIL_ACCENT.'">'.esc(inr($grand)).'</td></tr></table>';

attachmentsCard($data,'Attachments');
financeClosing('Kindly process the payment'.($relNow!==null?' of '.inr($relNow):'').' under the Suspense Account.');
pageEnd('Regards,','Recce Operations Team',$config);
