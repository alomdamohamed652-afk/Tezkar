"use client";
import {ProductionScreen} from "../../components/production-screen";

// The shop-floor view of production: the same screen with no money anywhere in it.
export default function StaffProductionPage(){
 return <ProductionScreen audience="STAFF" showMoney={false} heading="إنتاج الموظفين" subheading="سجّل الكمية والهالك للصنف والمرحلة المحددين من الطلبية؛ الأسعار والفلوس مش جزء من الشاشة دي." entryHeading="تسجيل إنتاج موظف"/>;
}
