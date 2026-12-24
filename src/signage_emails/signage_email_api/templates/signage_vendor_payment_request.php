<?php require_once __DIR__.'/_common.php';
/* Vendor Payment request (mailtype "vendor_payment"): the vendor cost is approved in full but paid in steps.
   The CRM sends only data; every total is worked out here from the figures if it is not sent.
   payment = {
     kind:'advance'|'full'|'balance'|'extra'|'recover',
     workPercent: 85                                           advance only: work completed so far
     returnedValue                                             recover only: already given back by the vendor
     project:{client,code,orderNo,period,shopCount,name},
     vendor:{vendorName,vendorNo,mobile,email,address,pan,gstin}, account:{bank,holder,number,ifsc,mobile},
     invoice:{number,date}                                     optional
     approvedValue (agreed vendor cost), releasedValue (paid so far), workValue (verified work, shops x rate),
     releaseNowValue / holdValue                               advance only
     releases:[{date,reference,note,amount,amountValue}]       optional, payments already made
     work:[{no,area,description,shops,rate,amount,amountValue,status}] optional, the verified work
     reason:'text'                                             extra only
   }
   advance : the approved cost is released in part now; the rest is on hold until the work is verified.
   balance : work verified, release the balance (an unused part of the approval is closed).
   extra   : verified work is above the approved cost; approval is asked by reply (APPROVED / NOT APPROVED).
   recover : verified work is lower than what is already paid; the excess is adjusted against the next payment. */
$s=is_array($data['payment']??null)?$data['payment']:[];
$kind=in_array(($s['kind']??''),['advance','full','balance','extra','recover'],true)?$s['kind']:'balance';
$p=is_array($s['project']??null)?$s['project']:[];
$v=is_array($s['vendor']??null)?$s['vendor']:[];
$acc=is_array($s['account']??null)?$s['account']:[];
$inv=is_array($s['invoice']??null)?$s['invoice']:[];
$releases=array_values(array_filter(is_array($s['releases']??null)?$s['releases']:[],'is_array'));
$work=array_values(array_filter(is_array($s['work']??null)?$s['work']:[],'is_array'));

if(!function_exists('inr')){function inr($v):string{
 $n=round((float)$v,2);$neg=$n<0;$str=number_format(abs($n),2,'.','');
 [$i,$d]=explode('.',$str);$last=substr($i,-3);$rest=strlen($i)>3?substr($i,0,-3):'';
 if($rest!=='')$last=preg_replace('/\B(?=(\d{2})+(?!\d))/',',',$rest).','.$last;
 return ($neg?'-':'').'₹'.$last.'.'.$d;
}}
$num=function($x):float{return is_numeric($x)?(float)$x:(float)preg_replace('/[^\d.]/','',(string)$x);};
$sumOf=function(array $list)use($num):float{$t=0.0;foreach($list as $r){$t+=isset($r['amountValue'])&&is_numeric($r['amountValue'])?(float)$r['amountValue']:$num($r['amount']??0);}return $t;};

$approved=$num($s['approvedValue']??0);
$released=isset($s['releasedValue'])?$num($s['releasedValue']):$sumOf($releases);
$workTotal=isset($s['workValue'])?$num($s['workValue']):$sumOf($work);

$within=min($workTotal,$approved);
$extra=max(0.0,$workTotal-$approved);
$heldLeft=max(0.0,$approved-$released);
$balanceDue=max(0.0,$within-$released);
$closed=max(0.0,$approved-max($workTotal,$released));
$returned=$num($s['returnedValue']??0);
$recover=max(0.0,$released-$workTotal-$returned);
$percent=min(100.0,max(0.0,$num($s['workPercent']??0)));
$relNow=isset($s['releaseNowValue'])?min($num($s['releaseNowValue']),$heldLeft):max(0.0,round($approved*$percent/100,2)-$released);
$relHold=isset($s['holdValue'])?$num($s['holdValue']):max(0.0,$approved-$released-$relNow);

/* Advance and full payment: a short approval mail with one table (the format the team already uses). */
if($kind==='advance'||$kind==='full'){
 $amount=$kind==='advance'?$relNow:$heldLeft;
 $bill=isset($s['billValue'])?$num($s['billValue']):$approved;
 $balance=max(0.0,$bill-$released-$amount);
 $plain=function(float $n):string{return str_replace('₹','',inr($n));};
 $status=trim((string)($s['workStatus']??''));
 if($status===''&&($percent>0||$kind==='full'))$status=($percent>0?$percent:100).'% Complete';
 $what=$kind==='advance'?'Vendor Advance':'Vendor Full Payment';
 $by=is_array($s['requestedBy']??null)?$s['requestedBy']:[];
 $f="font-family:Arial,Helvetica,sans-serif;color:#222222;";
 $head=['S.No','Project No','Vendor','Client','PO No','Bill Value',$kind==='advance'?'1st Advance Required Amount*':'Full Payment Required Amount*','Balance Amount','Work','Work Status'];
 $vals=['1',(string)($p['code']??''),(string)($v['vendorName']??''),(string)($p['client']??''),(string)($s['poNo']??''),$plain($bill),$plain($amount),$plain($balance),(string)($s['workName']??''),$status];
 echo '<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>'.esc($what).'</title></head><body style="margin:0;padding:16px;background:#ffffff;'.$f.'">';
 if(!empty($data['bodyHtml']))echo '<div style="font-size:14px;line-height:1.7">'.$data['bodyHtml'].'</div>';
 else echo '<p style="font-size:14px">Dear Sir,</p><p style="font-size:14px">Please approve to provide <strong>Rs.'.esc(preg_replace('/\.00$/','',$plain($amount))).'/-</strong> '.esc($what).' against the PO for the mentioned work.</p>';
 echo '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:14px 0;'.$f.'"><tr>';
 foreach($head as $h)echo '<th style="border:1px solid #000000;background:#ccccff;padding:9px 10px;font-size:13px;text-align:center">'.esc($h).'</th>';
 echo '</tr><tr>';
 foreach($vals as $i=>$val)echo '<td style="border:1px solid #000000;padding:9px 10px;font-size:13px;text-align:center'.($i===6?';color:#e00000;font-weight:700':'').'">'.esc($val).'</td>';
 echo '</tr></table>';
 echo '<p style="font-size:14px">Kindly approve.</p>';
 echo '<p style="font-size:13px;line-height:1.8;margin-top:28px">Thanks &amp; Regards,<br>'.esc((string)($by['name']??'Recce Operations Team')).((($by['mobile']??'')!=='')?'<br>'.esc($by['mobile']):'').'</p>';
 echo '<p style="font-size:11px;color:#888888">Request ID: '.esc($data['requestId']??'').'</p></body></html>';
 return;
}

if($kind==='advance'){
 $title='Vendor Payment - Advance Release Request';$sub='The vendor cost is approved. Please release only a part now; the rest stays on hold until the work is verified.';
 $typeLabel='Advance Payment';
}elseif($kind==='full'){
 $title='Vendor Payment - Full Amount Release Request';$sub='Please release the full approved amount to the vendor.';
 $typeLabel='Full Payment';$headLabel='Amount to Release';$headline=$heldLeft;$headBg='#e8f5ec';$headBd='#bfe3c9';
}elseif($kind==='extra'){
 $title='Vendor Payment - Extra Amount Approval';$sub='The verified work is above the approved vendor cost. Please approve the extra amount.';
 $typeLabel='Extra Amount';$headLabel='Extra Amount Requested';$headline=$extra;$headBg='#fff7e6';$headBd='#f5d9a3';
}elseif($kind==='recover'){
 $title='Vendor Payment - Excess Payment Adjustment';$sub='The verified work is lower than the amount already paid. The excess has to be adjusted.';
 $typeLabel='Excess Adjustment';$headLabel='Excess to be Adjusted';$headline=$recover;$headBg='#fdf2f2';$headBd='#f3c9cc';
}else{
 $title='Vendor Payment - Balance Release Request';$sub='The work is verified. Please release the balance that was kept on hold.';
 $typeLabel='Balance Payment';$headLabel='Balance to Release';$headline=$balanceDue;$headBg='#e8f5ec';$headBd='#bfe3c9';
}
pageStart($title,'',$config,'tag',(string)($data['requestId']??''));
financeGreeting($data);

/* A message written on the CRM mail screen (cleaned to simple tags by index_signage.php); no default text under the title. */
if(!empty($data['bodyHtml'])){echo '<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';margin:0 0 14px">'.$data['bodyHtml'].'</div>';}

/* 1. Project and vendor */
echo card('Project Details',rowsHtml([
 ['','Client',$p['client']??''],
 ['','Project Code',$p['code']??''],
 ['','Order No.',$p['orderNo']??''],
 ['','Work Period',$p['period']??''],
 ['','Total Shops',($p['shopCount']??'')!==''?$p['shopCount']:($p['shops']??'')],
 ['','Project',$p['name']??''],
]));
echo card('Vendor Details',rowsHtml([
 ['','Vendor',$v['vendorName']??''],
 ['','Vendor ID',$v['vendorNo']??''],
 ['','Mobile',$v['mobile']??''],
 ['','Email',$v['email']??''],
 ['','PAN',$v['pan']??''],
 ['','GST',$v['gstin']??''],
 ['','Invoice No.',$inv['number']??''],
 ['','Invoice Date',$inv['date']??''],
 ['','Address',$v['address']??''],
]));

/* 2. Figures at a glance */
$tile=function(string $label,string $val,string $w,string $bg='#f7f7f7',string $bd='#e5e5e5',string $col=MAIL_NAVY):string{
 return '<td width="'.$w.'%" valign="top" style="background:'.$bg.';border:1px solid '.$bd.';border-radius:8px;padding:11px 12px"><div style="font-size:10.5px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.'">'.esc($label).'</div><div style="font-size:17px;font-weight:700;margin-top:3px;color:'.$col.'">'.esc($val).'</div></td>';
};
echo '<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin:0 -6px 8px;width:calc(100% + 12px)"><tr>';
if($kind==='advance'){
 echo $tile('Approved Amount',inr($approved),'33').$tile('Release Now',inr($relNow),'33','#e8f5ec','#bfe3c9','#166534').$tile('On Hold',inr($relHold),'33','#fff7e6','#f5d9a3','#b45309');
}else{
 echo $tile('Approved Amount',inr($approved),'25').$tile('Paid so far',inr($released),'25').$tile('Work Verified',inr($workTotal),'25').$tile($headLabel,inr($headline),'25',$headBg,$headBd,MAIL_ACCENT);
}
echo '</tr></table>';

/* 3. How the amount is worked out */
$line=function(string $label,string $val,bool $total=false,string $note=''):string{
 $bg=$total?'background:#f2f2f2;':'';$w=$total?'font-weight:700;':'';
 return '<tr><td style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:'.MAIL_INK.';'.$bg.$w.'">'.esc($label).($note!==''?'<div style="font-size:11px;font-weight:400;color:'.MAIL_MUTED.'">'.esc($note).'</div>':'').'</td><td align="right" valign="top" style="padding:9px 10px;border-bottom:1px solid #ececec;font-size:12.5px;color:'.($total?MAIL_ACCENT:MAIL_INK).';'.$bg.$w.'">'.esc($val).'</td></tr>';
};
$sum='<table role="presentation" width="100%" cellpadding="0" cellspacing="0">';
if($kind==='advance'){
 $sum.=$line('Approved vendor cost',inr($approved));
 if($percent>0)$sum.=$line('Work completed',$percent.'%');
 if($released>0)$sum.=$line('Paid earlier',inr($released));
 $sum.=$line('On hold',inr($relHold),false,'Released after the work is verified');
 $sum.=$line('Release now',inr($relNow),true);
}elseif($kind==='full'){
 $sum.=$line('Approved vendor cost',inr($approved));
 if($released>0)$sum.=$line('Less: paid earlier',inr(-$released));
 $sum.=$line('Full amount to release',inr($heldLeft),true);
}elseif($kind==='extra'){
 $sum.=$line('Approved vendor cost',inr($approved));
 $sum.=$line('Work verified',inr($workTotal));
 $sum.=$line('Balance on hold (already approved)',inr($heldLeft),false,'Approved earlier, kept on hold after the first payment of '.inr($released));
 $sum.=$line('Extra over the approved cost',inr($extra),false,'Needs approval');
 $sum.=$line('Total to pay after approval',inr($heldLeft+$extra),true);
}elseif($kind==='recover'){
 $sum.=$line('Paid earlier',inr($released));
 $sum.=$line('Work verified',inr($workTotal));
 if($returned>0)$sum.=$line('Less: already returned',inr(-$returned));
 $sum.=$line('Amount to be returned',inr($recover),true,'Paid amount minus the verified work');
 if($closed>0)$sum.=$line('Approved but not needed',inr($closed),false,'Closed, no payment');
}else{
 $sum.=$line('Approved vendor cost',inr($approved));
 $sum.=$line('Work verified',inr($workTotal));
 $sum.=$line('Eligible amount',inr($within),false,'Lower of the approved cost and the verified work');
 $sum.=$line('Less: paid earlier',inr(-$released));
 $sum.=$line('Balance to release now',inr($balanceDue),true);
 if($closed>0)$sum.=$line('Approved but not needed',inr($closed),false,'Closed, no payment');
}
echo card('Amount Details',$sum.'</table>');

if($kind==='extra'&&trim((string)($s['reason']??''))!=='')echo card('Reason for Extra Amount','<div style="font-size:13px;line-height:1.7;color:'.MAIL_INK.';padding:8px 8px 4px">'.nl2br(esc($s['reason'])).'</div>');

/* 4. Payments already made, and the verified work */
$th=function(string $t,string $al='right'):string{return '<td align="'.$al.'" style="padding:9px 8px;font-size:11px;font-weight:700;letter-spacing:.3px;text-transform:uppercase;color:'.MAIL_MUTED.';background:#f5f5f5;border-bottom:1px solid #d1d5db">'.esc($t).'</td>';};
$td=function(string $t,string $al='left',string $x=''):string{return '<td align="'.$al.'" valign="top" style="padding:9px 8px;border-bottom:1px solid #f0f1f3;font-size:12.5px;color:'.MAIL_INK.';'.$x.'">'.esc($t).'</td>';};
$money=function(array $r)use($num):string{return inr(isset($r['amountValue'])&&is_numeric($r['amountValue'])?(float)$r['amountValue']:$num($r['amount']??0));};
if($releases){
 $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No','left').$th('Date','left').$th('Reference','left').$th('Note','left').$th('Amount').'</tr>';
 foreach($releases as $i=>$r)$b.='<tr>'.$td((string)($i+1)).$td((string)($r['date']??'')).$td((string)($r['reference']??'')).$td((string)($r['note']??'')).$td($money($r),'right','font-weight:600').'</tr>';
 $b.='<tr><td colspan="4" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total paid</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.';background:#f2f2f2">'.esc(inr($released)).'</td></tr></table>';
 echo card('Payments Already Made',$b);
}
if($work&&$kind!=='advance'){
 $b='<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'.$th('Sr.No','left').$th('Area / Work','left').$th('Shops').$th('Rate').$th('Status','left').$th('Amount').'</tr>';
 foreach($work as $i=>$r)$b.='<tr>'.$td((string)($r['no']??($i+1))).$td(trim((string)($r['area']??'').' '.(string)($r['description']??''))).$td((string)($r['shops']??''),'right').$td((string)($r['rate']??''),'right').$td((string)($r['status']??'Verified')).$td($money($r),'right','font-weight:600').'</tr>';
 $b.='<tr><td colspan="5" align="right" style="padding:10px 8px;font-size:12.5px;font-weight:700;background:#f2f2f2">Total verified work</td><td align="right" style="padding:10px 8px;font-size:13px;font-weight:700;color:'.MAIL_ACCENT.';background:#f2f2f2">'.esc(inr($workTotal)).'</td></tr></table>';
 echo card('Verified Work',$b);
}

/* 5. Vendor bank details (only when money is going out) */
if($kind!=='recover'){
 $bank='';
 if(trim((string)($acc['number']??''))==='')$bank.='<div style="padding:8px 10px;margin:0 6px 8px;border-radius:6px;background:#fef2f2;color:#b91c1c;font-size:12.5px;font-weight:700">Vendor bank details not saved yet. Operations will share them.</div>';
 $bank.=rowsHtml([['','Bank',$acc['bank']??''],['','Account Holder',$acc['holder']??''],['','Account Number',$acc['number']??''],['','IFSC Code',$acc['ifsc']??''],['','Mobile Number',$acc['mobile']??'']]);
 echo card('Vendor Bank Details',$bank);
}

attachmentsCard($data,'Attachments','','','Invoice and the work verification sheet');

/* 6. What is asked */
if($kind==='extra'){
 replyChoices('Please reply to this email with exactly one of the following:');
 noteBar('APPROVED pays the extra '.inr($extra).' together with the balance on hold. NOT APPROVED pays only the approved balance. Please keep the Request ID in the subject.');
}elseif($kind==='recover'){
}elseif($kind==='advance'){
}elseif($kind==='full'){
}else{
}
pageEnd('Regards,','Recce Operations Team',$config);
