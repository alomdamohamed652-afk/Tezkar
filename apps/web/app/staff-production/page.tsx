"use client";
import {ProductionScreen} from "../production/page";

// The shop-floor view of production: the same screen with no money anywhere in it.
export default function StaffProductionPage(){
 return <ProductionScreen showMoney={false}/>;
}
